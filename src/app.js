// The Worker's router (Hono): security headers, cookies, sign-in, app API, webhooks.
// Static files never reach this code: Cloudflare serves them from public/ (see the
// assets block in wrangler.jsonc and public/_headers). See docs/04-backend-api.md.
import crypto from 'node:crypto';
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { createServices } from './services.js';
import { StravaError } from './strava.js';
import { PENDING_TTL_MS, INVITE_WINDOW_MS } from './sync.js';
import { buildLeaderboard, listMembers, memberActivities } from './leaderboard.js';
import { currentWeek } from './time.js';
import { defaultNickname, cleanNickname } from './names.js';
import { TargetError } from './targets.js';
import { goalHit } from './goal.js';
import { cleanSubscription } from './push.js';
import { ensureBootstrapRoom, roomByCode, joinRoom, leaveRoom, renameRoom, currentMembership, roomsOf, ROOM_NAME_MAX } from './rooms.js';

const SESSION_MAX_AGE_S = 180 * 24 * 60 * 60;
const SESSION_TOUCH_MS = 60 * 60 * 1000; // update last_seen_at at most hourly: saves a D1 write per request
const SYNC_COOLDOWN_MS = 60 * 1000;
const LOCKOUT_MAX_FAILURES = 20;
const API_BODY_LIMIT = 10 * 1024;
const WEBHOOK_BODY_LIMIT = 20 * 1024;

export const CSP = [
  "default-src 'self'",
  "img-src 'self' data:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join('; ');

export const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const randomToken = () => crypto.randomBytes(32).toString('base64url');

/** Constant-time string comparison (via fixed-length hashes). */
export function safeEqual(a, b) {
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(String(a)).digest(),
    crypto.createHash('sha256').update(String(b)).digest(),
  );
}

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code; // optional, for the client to act on (e.g. 'no-room')
  }
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page(c, status, title, message, { showOpenApp = true } = {}) {
  return c.html(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#1c1c1e">
<title>${escapeHtml(title)} · Weekly Leaderboard</title>
<link rel="stylesheet" href="/styles.css">
</head>
<body>
<main class="callback">
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    ${showOpenApp ? '<p><a class="button" href="/">Open the leaderboard</a></p>' : ''}
  </div>
</main>
</body>
</html>`, status, { 'Cache-Control': 'no-store' });
}

const isJson = (c) => (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase() === 'application/json';

/** Reads a JSON body of at most `limit` bytes. Empty body → {}. */
async function readJson(c, limit) {
  if (Number(c.req.header('content-length') || 0) > limit) throw new HttpError(413, 'Request too large');
  const buf = await c.req.arrayBuffer();
  if (buf.byteLength > limit) throw new HttpError(413, 'Request too large');
  if (!buf.byteLength) return {};
  try {
    return JSON.parse(new TextDecoder().decode(buf));
  } catch {
    throw new HttpError(400, 'Bad request');
  }
}

export function createApp() {
  const app = new Hono();

  // Services per invocation, and the security headers on every response.
  app.use('*', async (c, next) => {
    c.set('svc', createServices(c.env));
    await next();
    c.res.headers.set('Content-Security-Policy', CSP);
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Referrer-Policy', 'same-origin');
    c.get('svc').checkBudget(`${c.req.method} ${c.req.path}`);
  });

  const svc = (c) => c.get('svc');
  const cookieOpts = (c) => ({ httpOnly: true, sameSite: 'Lax', secure: svc(c).config.secureCookies, path: '/' });
  const putCookie = (c, name, value, maxAgeS) => setCookie(c, name, value, { ...cookieOpts(c), maxAge: maxAgeS });
  const dropCookie = (c, name) => deleteCookie(c, name, cookieOpts(c));

  /** Signs this device in. `roomId`: the room to show first (the one whose code they just used). */
  async function startSession(c, athleteId, roomId = null) {
    const token = randomToken();
    const now = Date.now();
    await svc(c).db.run(
      'INSERT INTO sessions (token_hash, athlete_id, created_at, last_seen_at, room_id) VALUES (?, ?, ?, ?, ?)',
      sha256(token), athleteId, now, now, roomId);
    putCookie(c, 'sid', token, SESSION_MAX_AGE_S);
  }

  /**
   * You, in the room this device is looking at: your name and choices there, the room, and every
   * room you're in. With no room (you left them all), room is null and onboarded is false.
   */
  async function profile(db, athleteId, sessionRoomId) {
    const [a, m, rooms] = await Promise.all([
      db.one('SELECT nickname, last_sync_at FROM athletes WHERE id = ?', athleteId),
      currentMembership(db, athleteId, sessionRoomId),
      roomsOf(db, athleteId),
    ]);
    if (!a) throw new HttpError(401, 'Not signed in');
    return {
      nickname: m?.nickname ?? a.nickname,
      shareOptIn: m?.share_opt_in === 1,
      shareActivities: m?.share_activities === 1,
      onboarded: m?.onboarded === 1,
      lastSyncAt: a.last_sync_at ? new Date(a.last_sync_at).toISOString() : null,
      room: m ? { id: m.roomId, name: m.roomName, code: m.roomCode } : null,
      rooms: rooms.map((r) => ({ id: r.id, name: r.name, current: r.id === m?.roomId })),
    };
  }

  // Every POST must be JSON: that's the CSRF protection.
  const requireJson = async (c, next) => {
    if (c.req.method === 'POST' && !isJson(c)) return c.json({ error: 'Expected JSON' }, 415);
    if (c.req.method === 'POST') c.set('body', await readJson(c, API_BODY_LIMIT));
    await next();
  };
  const body = (c) => c.get('body') ?? {};

  app.use('/api/*', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });
  app.use('/auth/status', async (c, next) => {
    await next();
    c.res.headers.set('Cache-Control', 'no-store');
  });

  app.use('/api/*', requireJson, async (c, next) => {
    const { db } = svc(c);
    const sid = getCookie(c, 'sid');
    const session = sid ? await db.one('SELECT * FROM sessions WHERE token_hash = ?', sha256(sid)) : null;
    if (!session) return c.json({ error: 'Not signed in' }, 401);
    const now = Date.now();
    if (now - session.last_seen_at > SESSION_TOUCH_MS) {
      await db.run('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?', now, session.token_hash);
    }
    c.set('athleteId', session.athlete_id);
    c.set('sessionHash', session.token_hash);
    c.set('sessionRoomId', session.room_id);
    await next();
  });

  /**
   * The room this request is about: the session's room if the athlete is still in it, else the
   * room they joined most recently (remembered for next time). 409 if they're in no room.
   */
  async function roomOf(c) {
    const { db } = svc(c);
    const m = await currentMembership(db, c.get('athleteId'), c.get('sessionRoomId'));
    if (!m) throw new HttpError(409, 'Join a room first.', 'no-room');
    if (m.roomId !== c.get('sessionRoomId')) {
      await db.run('UPDATE sessions SET room_id = ? WHERE token_hash = ?', m.roomId, c.get('sessionHash'));
      c.set('sessionRoomId', m.roomId);
    }
    return m;
  }

  // Also checks the database, so a broken D1 binding shows up here.
  app.get('/healthz', async (c) => {
    await svc(c).db.one('SELECT 1 AS ok');
    return c.json({ ok: true });
  });

  // ---------- Sign-in ----------

  app.post('/auth/start', requireJson, async (c) => {
    const { db, config, strava } = svc(c);
    const now = Date.now();
    const { n } = await db.one('SELECT COUNT(*) AS n FROM invite_failures WHERE at > ?', now - INVITE_WINDOW_MS);
    if (n >= LOCKOUT_MAX_FAILURES) {
      return c.json({ error: 'Too many wrong room codes. Try again in an hour.' }, 429);
    }

    // The room code (still sent as inviteCode). Optional for someone who's been here before.
    const raw = body(c).inviteCode;
    const code = typeof raw === 'string' ? raw.trim() : '';
    let room = null;
    if (code) {
      await ensureBootstrapRoom(db, config);
      room = await roomByCode(db, code);
      if (!room) {
        await db.run('INSERT INTO invite_failures (at) VALUES (?)', now);
        return c.json({ error: "That room code isn't right." }, 403);
      }
    }

    const state = randomToken();
    const claim = randomToken();
    await db.run('INSERT INTO pending_logins (state_hash, claim_hash, invited, created_at, room_id) VALUES (?, ?, ?, ?, ?)',
      sha256(state), sha256(claim), room ? 1 : 0, now, room?.id ?? null);
    putCookie(c, 'pl', claim, PENDING_TTL_MS / 1000);
    return c.json({ url: strava.authorizeUrl(state) });
  });

  app.get('/auth/callback', async (c) => {
    const { db, strava, sync, log } = svc(c);
    const { code, state, scope, error } = c.req.query();
    if (error) {
      return page(c, 400, 'Connection cancelled', "You didn't connect Strava. Go back to the app to try again.");
    }
    if (!code || !state) {
      return page(c, 400, 'Something went wrong', 'The sign-in link was incomplete. Go back to the app and try again.');
    }

    const stateHash = sha256(state);
    const pending = await db.one('SELECT * FROM pending_logins WHERE state_hash = ?', stateHash);
    if (!pending || Date.now() - pending.created_at > PENDING_TTL_MS) {
      if (pending) await db.run('DELETE FROM pending_logins WHERE state_hash = ?', stateHash);
      return page(c, 400, 'Link expired', 'That sign-in link is too old. Go back to the app and connect again.');
    }
    if (pending.athlete_id) {
      return page(c, 200, "You're connected", 'Switch back to the app to see the leaderboard.');
    }

    const scopes = String(scope ?? '').split(/[,\s]+/);
    if (!scopes.includes('activity:read') && !scopes.includes('activity:read_all')) {
      return page(c, 400, 'Activity access needed',
        'The leaderboard needs permission to read your activities. Go back to the app, connect again, and leave "View data about your activities" ticked.');
    }

    let tokens;
    try {
      tokens = await strava.exchangeCode(code);
    } catch (err) {
      log.error(`Token exchange failed: ${err.message}`);
      return page(c, 502, "Strava didn't respond", 'Go back to the app and try connecting again in a minute.');
    }
    const athlete = tokens.athlete ?? {};
    const athleteId = Number(athlete.id);
    const expiresAt = Number(tokens.expires_at);
    if (!Number.isSafeInteger(athleteId) || !tokens.access_token || !tokens.refresh_token || !Number.isFinite(expiresAt)) {
      log.error('Token exchange returned an unexpected response');
      return page(c, 502, "Strava didn't respond", 'Go back to the app and try connecting again in a minute.');
    }

    const isNew = !(await db.one('SELECT 1 AS ok FROM athletes WHERE id = ?', athleteId));
    if (isNew && !pending.room_id) {
      try {
        await strava.revokeToken(tokens.access_token);
      } catch (err) {
        log.error(`Revoke after missing invite code failed: ${err.message}`);
      }
      await db.run('DELETE FROM pending_logins WHERE state_hash = ?', stateHash);
      return page(c, 403, 'Room code needed',
        'First time here? Go back to the app, enter the room code your friend sent you, then connect again.');
    }

    // New sign-ins keep the nickname and sharing choice an athlete already set.
    await db.run(
      `INSERT INTO athletes (id, nickname, access_token, refresh_token, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         access_token  = excluded.access_token,
         refresh_token = excluded.refresh_token,
         expires_at    = excluded.expires_at,
         refresh_lock_until = NULL`,
      athleteId, defaultNickname(athlete.firstname, athlete.lastname),
      tokens.access_token, tokens.refresh_token, expiresAt, Date.now());
    // A room code adds them to that room (if they aren't in it already).
    if (pending.room_id) await joinRoom(db, athleteId, pending.room_id);
    try {
      await sync.syncAthlete(athleteId);
    } catch (err) {
      log.error(`First sync failed: ${err.message}`); // the catch-up will retry
    }

    const claim = getCookie(c, 'pl');
    if (claim && safeEqual(sha256(claim), pending.claim_hash)) {
      await db.run('DELETE FROM pending_logins WHERE state_hash = ?', stateHash);
      dropCookie(c, 'pl');
      await startSession(c, athleteId, pending.room_id);
      return c.redirect('/', 303);
    }

    await db.run('UPDATE pending_logins SET athlete_id = ? WHERE state_hash = ?', athleteId, stateHash);
    return page(c, 200, "You're connected", 'Switch back to the leaderboard app on your Home Screen to finish.', {
      showOpenApp: false,
    });
  });

  app.get('/auth/status', async (c) => {
    const { db } = svc(c);
    const claim = getCookie(c, 'pl');
    if (!claim) return c.json({ status: 'none' });
    const pending = await db.one(
      `SELECT p.*, a.id AS athlete_exists FROM pending_logins p
         LEFT JOIN athletes a ON a.id = p.athlete_id
        WHERE p.claim_hash = ?`, sha256(claim));
    if (!pending || Date.now() - pending.created_at > PENDING_TTL_MS) {
      if (pending) await db.run('DELETE FROM pending_logins WHERE state_hash = ?', pending.state_hash);
      dropCookie(c, 'pl');
      return c.json({ status: 'expired' });
    }
    if (!pending.athlete_id || !pending.athlete_exists) return c.json({ status: 'pending' });
    // Claim it: only one poll can win, so a claim cookie gives out one session.
    const { changes } = await db.run('DELETE FROM pending_logins WHERE state_hash = ?', pending.state_hash);
    dropCookie(c, 'pl');
    if (!changes) return c.json({ status: 'expired' });
    await startSession(c, pending.athlete_id, pending.room_id);
    return c.json({ status: 'done' });
  });

  // ---------- App API ----------

  app.get('/api/me', async (c) => c.json(await profile(svc(c).db, c.get('athleteId'), c.get('sessionRoomId'))));

  app.post('/api/me', async (c) => {
    const { db } = svc(c);
    const nickname = cleanNickname(body(c).nickname);
    if (!nickname) return c.json({ error: 'Pick a name between 1 and 24 characters.' }, 400);
    const { roomId } = await roomOf(c);
    // shareActivities is optional (onboarding doesn't send it): left as it is when missing.
    const shareActivities = typeof body(c).shareActivities === 'boolean' ? (body(c).shareActivities ? 1 : 0) : null;
    await db.batch([
      // Your name and choices in this room only.
      db.stmt(`UPDATE room_members SET nickname = ?, share_opt_in = ?, onboarded = 1,
                 share_activities = COALESCE(?, share_activities) WHERE room_id = ? AND athlete_id = ?`,
        nickname, body(c).shareOptIn === true ? 1 : 0, shareActivities, roomId, c.get('athleteId')),
      // The name the next room you join starts you with.
      db.stmt('UPDATE athletes SET nickname = ? WHERE id = ?', nickname, c.get('athleteId')),
    ]);
    return c.json(await profile(db, c.get('athleteId'), roomId));
  });

  app.get('/api/history', async (c) => {
    const { db, weekly } = svc(c);
    const m = await roomOf(c);
    return c.json(await weekly.historyFor(c.get('athleteId'), m.roomId, m.share_opt_in === 1));
  });

  app.get('/api/members', async (c) => {
    const { db } = svc(c);
    const m = await roomOf(c);
    const result = await listMembers(db, c.get('athleteId'), m.roomId);
    if (!result) return c.json({ error: 'Not signed in' }, 401);
    // Members can see the room's code, to bring in a friend, and who last renamed the room
    // (by their name here, only while they're still in it).
    const renamed = await db.one(
      `SELECT rm.athlete_id AS id, rm.nickname, r.renamed_at AS at FROM rooms r
         JOIN room_members rm ON rm.room_id = r.id AND rm.athlete_id = r.renamed_by AND rm.onboarded = 1
        WHERE r.id = ?`, m.roomId);
    return c.json({
      ...result,
      room: { id: m.roomId, name: m.roomName },
      inviteCode: m.roomCode,
      renamedBy: renamed ? { nickname: renamed.nickname, isYou: renamed.id === c.get('athleteId'), at: new Date(renamed.at).toISOString() } : null,
    });
  });

  // Someone's activities this week, for the People screen. Only between two people who both
  // share their activities (a separate opt-in). Stats only: never titles.
  app.get('/api/members/:key/activities', async (c) => {
    const { db, config } = svc(c);
    const { roomId } = await roomOf(c);
    const result = await memberActivities(db, {
      viewerId: c.get('athleteId'), roomId, key: c.req.param('key'), week: currentWeek(config.timeZone), timeZone: config.timeZone,
    });
    if (result.error) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.get('/api/leaderboard', async (c) => {
    const { db, config, targets, weekly, awards } = svc(c);
    const viewerId = c.get('athleteId');
    const m = await roomOf(c);
    const week = currentWeek(config.timeZone);
    const opts = { week, viewerId, roomId: m.roomId, timeZone: config.timeZone };
    const [board, target] = await Promise.all([
      buildLeaderboard(db, { ...opts, sport: c.req.query('sport') }),
      targets.state(viewerId, m.roomId),
    ]);
    if (!board) return c.json({ error: 'Not signed in' }, 401);
    board.room = { id: m.roomId, name: m.roomName };
    board.newAwards = await awards.unseen(viewerId); // the red number on the trophy
    const recap = await weekly.recapFor(viewerId, m.roomId, board.sharing);
    if (target.active) {
      // Progress always counts runs and walks together, whatever sport filter is on. The run and
      // walk km are shown beside the Sweat as raw stats.
      const all = board.sport === 'all' ? board : await buildLeaderboard(db, { ...opts, sport: 'all' });
      const reached = all.entries.filter((e) => goalHit(target.active, e));
      Object.assign(target.active, {
        you: { sweat: all.me.sweat, run: all.me.runDistance, walk: all.me.walkDistance },
        members: all.entries.length,
        reached: reached.length,
        reachedKeys: reached.map((e) => e.key),
      });
    }
    return c.json({ ...board, target, recap });
  });

  // ---------- Awards ----------
  // Earned per Strava account, not per room. The room only decides whose names you see on them.

  app.get('/api/awards', async (c) => {
    const m = await roomOf(c);
    return c.json({ awards: await svc(c).awards.list(c.get('athleteId'), m.roomId) });
  });

  app.post('/api/awards/seen', async (c) => {
    const { awards } = svc(c);
    await awards.markSeen(c.get('athleteId'), body(c).ids);
    return c.json({ newAwards: await awards.unseen(c.get('athleteId')) });
  });

  // ---------- Notifications (Web Push) ----------

  app.get('/api/push', async (c) => {
    const { push } = svc(c);
    return c.json({
      enabled: push.enabled,
      publicKey: push.publicKey,
      devices: push.enabled ? await push.devices(c.get('athleteId')) : 0,
    });
  });

  app.post('/api/push/subscribe', async (c) => {
    const { push, config } = svc(c);
    if (!push.enabled) return c.json({ error: "Notifications aren't set up on this server." }, 503);
    const sub = cleanSubscription(body(c), config.pushAllowedHosts);
    if (!sub) return c.json({ error: "That doesn't look like a push subscription." }, 400);
    await push.subscribe(c.get('athleteId'), sub);
    return c.json({ ok: true });
  });

  app.post('/api/push/unsubscribe', async (c) => {
    await svc(c).push.unsubscribe(c.get('athleteId'), body(c).endpoint);
    return c.json({ ok: true });
  });

  /** Sends a notification to your own devices, to check they're on. */
  app.post('/api/push/test', async (c) => {
    const { push } = svc(c);
    const reached = await push.notify([c.get('athleteId')], {
      title: 'Notifications are on',
      body: "You'll hear when someone passes you, and get a recap every Monday.",
      tag: 'test',
      url: '/',
    }, { ttl: 60 * 60 });
    return c.json({ ok: true, delivered: reached.length > 0 });
  });

  // ---------- Group target ----------

  const targetAction = (name) => async (c) => {
    const { targets } = svc(c);
    try {
      const { roomId } = await roomOf(c);
      const result = (await targets[name](c.get('athleteId'), roomId, body(c))) ?? {};
      return c.json({ ...result, ...(await targets.state(c.get('athleteId'), roomId)) });
    } catch (err) {
      if (err instanceof TargetError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  };

  app.get('/api/target', async (c) => c.json(await svc(c).targets.state(c.get('athleteId'), (await roomOf(c)).roomId)));
  app.post('/api/target', targetAction('propose'));
  app.post('/api/target/vote', targetAction('vote'));
  app.post('/api/target/withdraw', targetAction('withdraw'));

  app.post('/api/sync', async (c) => {
    const { db, sync, log } = svc(c);
    const athleteId = c.get('athleteId');
    const row = await db.one('SELECT last_sync_at FROM athletes WHERE id = ?', athleteId);
    const wait = row?.last_sync_at ? row.last_sync_at + SYNC_COOLDOWN_MS - Date.now() : 0;
    if (wait > 0) {
      return c.json({ error: 'Already up to date.', retryAfter: Math.ceil(wait / 1000) }, 429);
    }
    try {
      const activities = await sync.syncAthlete(athleteId, { notify: true });
      return c.json({ ok: true, activities });
    } catch (err) {
      if (err instanceof StravaError) {
        log.error(`Manual sync failed: ${err.message}`);
        return c.json({ error: "Couldn't reach Strava. Try again in a bit." }, 502);
      }
      throw err;
    }
  });

  // ---------- Rooms ----------
  // Rooms are created by the owner (npm run room -- create "Name"). Members join with a room
  // code, switch between their rooms (per device), and can leave any room but their last.

  app.post('/api/rooms/select', async (c) => {
    const { db } = svc(c);
    const id = Number(body(c).id);
    const member = Number.isSafeInteger(id)
      && await db.one('SELECT 1 AS ok FROM room_members WHERE room_id = ? AND athlete_id = ?', id, c.get('athleteId'));
    if (!member) return c.json({ error: "You're not in that room." }, 404);
    await db.run('UPDATE sessions SET room_id = ? WHERE token_hash = ?', id, c.get('sessionHash'));
    return c.json(await profile(db, c.get('athleteId'), id));
  });

  app.post('/api/rooms/join', async (c) => {
    const { db, config } = svc(c);
    const now = Date.now();
    const { n } = await db.one('SELECT COUNT(*) AS n FROM invite_failures WHERE at > ?', now - INVITE_WINDOW_MS);
    if (n >= LOCKOUT_MAX_FAILURES) return c.json({ error: 'Too many wrong room codes. Try again in an hour.' }, 429);
    await ensureBootstrapRoom(db, config);
    const room = await roomByCode(db, body(c).code);
    if (!room) {
      await db.run('INSERT INTO invite_failures (at) VALUES (?)', now);
      return c.json({ error: "That room code isn't right." }, 403);
    }
    await joinRoom(db, c.get('athleteId'), room.id);
    await db.run('UPDATE sessions SET room_id = ? WHERE token_hash = ?', room.id, c.get('sessionHash'));
    return c.json(await profile(db, c.get('athleteId'), room.id));
  });

  // Anyone in the room (who has picked a name there) can rename it, like a group chat.
  app.post('/api/rooms/rename', async (c) => {
    const { db } = svc(c);
    const m = await roomOf(c);
    if (m.onboarded !== 1) return c.json({ error: 'Pick your name in this room first.' }, 403);
    const name = await renameRoom(db, m.roomId, c.get('athleteId'), body(c).name);
    if (!name) return c.json({ error: `Pick a room name between 1 and ${ROOM_NAME_MAX} characters.` }, 400);
    return c.json(await profile(db, c.get('athleteId'), m.roomId));
  });

  app.post('/api/rooms/leave', async (c) => {
    const { db } = svc(c);
    const athleteId = c.get('athleteId');
    const id = Number(body(c).id);
    const rooms = await roomsOf(db, athleteId);
    if (!rooms.some((r) => r.id === id)) return c.json({ error: "You're not in that room." }, 404);
    if (rooms.length === 1) {
      return c.json({ error: "This is your only room. To leave the app, use Disconnect in Settings." }, 409);
    }
    await leaveRoom(db, athleteId, id);
    return c.json(await profile(db, athleteId, c.get('sessionRoomId') === id ? null : c.get('sessionRoomId')));
  });

  app.post('/api/logout', async (c) => {
    await svc(c).db.run('DELETE FROM sessions WHERE token_hash = ?', c.get('sessionHash'));
    dropCookie(c, 'sid');
    return c.json({ ok: true });
  });

  app.post('/api/disconnect', async (c) => {
    const { db, strava, log } = svc(c);
    const athleteId = c.get('athleteId');
    const athlete = await db.one('SELECT access_token FROM athletes WHERE id = ?', athleteId);
    if (athlete) {
      try {
        await strava.revokeToken(athlete.access_token);
      } catch (err) {
        log.error(`Revoke on disconnect failed: ${err.message}`);
      }
      await db.run('DELETE FROM athletes WHERE id = ?', athleteId); // cascades to activities and sessions
    }
    dropCookie(c, 'sid');
    return c.json({ ok: true });
  });

  app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404));

  // ---------- Webhooks ----------

  app.get('/webhook', (c) => {
    const { config } = svc(c);
    const mode = c.req.query('hub.mode');
    const challenge = c.req.query('hub.challenge');
    const token = c.req.query('hub.verify_token');
    if (mode === 'subscribe' && token && challenge && safeEqual(token, config.webhookVerifyToken)) {
      return c.json({ 'hub.challenge': challenge });
    }
    return c.text('Forbidden', 403);
  });

  app.post('/webhook', async (c) => {
    const { config, sync, log } = svc(c);
    const event = await readJson(c, WEBHOOK_BODY_LIMIT);
    if (!event || typeof event !== 'object') return c.text('OK');
    if (config.subscriptionId && Number(event.subscription_id) !== config.subscriptionId) {
      log.warn(`Ignored a webhook event for subscription ${event.subscription_id}`);
      return c.text('OK');
    }
    // Strava needs the 200 within 2 seconds: reply now, finish the work afterwards.
    c.executionCtx.waitUntil(
      sync.handleEvent(event)
        .catch((err) => log.error(`Webhook event failed: ${err.message}`))
        .finally(() => svc(c).checkBudget('Webhook event')),
    );
    return c.text('OK');
  });

  // ---------- Errors ----------

  app.notFound((c) => c.text('Not found', 404));

  app.onError((err, c) => {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) (c.get('svc')?.log ?? console).error(err.stack || err.message);
    const message = status === 413 ? 'Request too large'
      : status === 400 ? 'Bad request'
      : status === 401 ? 'Not signed in'
      : status === 409 && err instanceof HttpError ? err.message // e.g. "Join a room first."
      : 'Something went wrong';
    return c.json(err instanceof HttpError && err.code ? { error: message, code: err.code } : { error: message }, status);
  });

  return app;
}
