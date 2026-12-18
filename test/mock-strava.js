// A small fake Strava for tests: OAuth token, refresh and revoke, plus the two activity endpoints.
// Codes look like "code-101", which means athlete 101.
import http from 'node:http';
import crypto from 'node:crypto';

export async function startMockStrava() {
  const athletes = new Map(); // id → { firstname, lastname }
  const activities = new Map(); // id → activity (with athlete.id)
  const accessTokens = new Map(); // token → athleteId
  const refreshTokens = new Map(); // token → athleteId
  const calls = { exchanges: [], refreshes: [], revokes: [], lists: [], gets: [] };

  const rand = () => crypto.randomBytes(6).toString('hex');

  function issue(athleteId) {
    const access = `at-${athleteId}-${rand()}`;
    const refresh = `rt-${athleteId}-${rand()}`;
    accessTokens.set(access, athleteId);
    refreshTokens.set(refresh, athleteId);
    return { access_token: access, refresh_token: refresh, expires_at: Math.floor(Date.now() / 1000) + 6 * 3600, expires_in: 21600 };
  }

  async function readBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    return Buffer.concat(chunks).toString();
  }

  function send(res, status, body) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://mock');
    const body = req.method === 'POST' ? new URLSearchParams(await readBody(req)) : null;

    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      if (body.get('grant_type') === 'authorization_code') {
        const m = /^code-(\d+)$/.exec(body.get('code') || '');
        if (!m) return send(res, 400, { message: 'Bad Request' });
        const id = Number(m[1]);
        calls.exchanges.push(id);
        const a = athletes.get(id) ?? { firstname: `First${id}`, lastname: `Last${id}` };
        return send(res, 200, { token_type: 'Bearer', ...issue(id), athlete: { id, ...a } });
      }
      if (body.get('grant_type') === 'refresh_token') {
        const id = refreshTokens.get(body.get('refresh_token'));
        if (!id) return send(res, 400, { message: 'Bad Request' });
        refreshTokens.delete(body.get('refresh_token')); // old refresh token stops working
        calls.refreshes.push(id);
        return send(res, 200, { token_type: 'Bearer', ...issue(id) });
      }
      return send(res, 400, { message: 'Bad Request' });
    }

    // Stand-in for Strava's approval page (used by `npm run demo`): approves straight away.
    if (req.method === 'GET' && url.pathname === '/oauth/authorize') {
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.search = new URLSearchParams({
        code: `code-${url.searchParams.get('demo_athlete') || 1}`,
        state: url.searchParams.get('state') || '',
        scope: `read,${url.searchParams.get('scope') || 'activity:read'}`,
      });
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/oauth/revoke') {
      const token = body.get('token');
      calls.revokes.push({ token, athleteId: accessTokens.get(token) ?? null, auth: req.headers.authorization });
      accessTokens.delete(token);
      return send(res, 200);
    }

    const auth = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const athleteId = auth && accessTokens.get(auth[1]);

    if (req.method === 'GET' && url.pathname === '/api/v3/athlete/activities') {
      if (!athleteId) return send(res, 401, { message: 'Authorization Error' });
      calls.lists.push(athleteId);
      const after = Number(url.searchParams.get('after')) * 1000;
      const perPage = Number(url.searchParams.get('per_page') || 30);
      const page = Number(url.searchParams.get('page') || 1);
      const mine = [...activities.values()]
        .filter((a) => a.athlete.id === athleteId && Date.parse(a.start_date) > after && a.visibility !== 'only_me')
        .sort((x, y) => Date.parse(x.start_date) - Date.parse(y.start_date));
      return send(res, 200, mine.slice((page - 1) * perPage, page * perPage));
    }

    const one = /^\/api\/v3\/activities\/(\d+)$/.exec(url.pathname);
    if (req.method === 'GET' && one) {
      if (!athleteId) return send(res, 401, { message: 'Authorization Error' });
      const id = Number(one[1]);
      calls.gets.push(id);
      const a = activities.get(id);
      if (!a) return send(res, 404, { message: 'Record Not Found' });
      if (a.athlete.id !== athleteId) return send(res, 403, { message: 'Forbidden' });
      return send(res, 200, a);
    }

    send(res, 404, { message: 'Not Found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    oauthBase: `${base}/oauth`,
    apiBase: `${base}/api/v3`,
    calls,
    setAthlete(id, firstname, lastname) {
      athletes.set(id, { firstname, lastname });
    },
    addActivity({ id, athleteId, start, sportType = 'Run', distance = 5000, movingTime = 1800, elevation = 20, name = 'Activity', ...rest }) {
      const a = {
        id,
        athlete: { id: athleteId },
        name,
        sport_type: sportType,
        type: sportType,
        start_date: new Date(start).toISOString(),
        distance,
        moving_time: movingTime,
        total_elevation_gain: elevation,
        private: false,
        visibility: 'everyone',
        ...rest,
      };
      activities.set(id, a);
      return a;
    },
    updateActivity(id, changes) {
      Object.assign(activities.get(id), changes);
    },
    /** The athlete revokes the app in Strava: all their tokens stop working. */
    deauthorize(athleteId) {
      for (const [t, id] of accessTokens) if (id === athleteId) accessTokens.delete(t);
      for (const [t, id] of refreshTokens) if (id === athleteId) refreshTokens.delete(t);
    },
    removeActivity(id) {
      activities.delete(id);
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
