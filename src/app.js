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
  constructor(status, message) {
    super(message);
    this.status = status;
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

  async function startSession(c, athleteId) {
    const token = randomToken();
    const now = Date.now();
    await svc(c).db.run(
      'INSERT INTO sessions (token_hash, athlete_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)',
      sha256(token), athleteId, now, now);
    putCookie(c, 'sid', token, SESSION_MAX_AGE_S);
  }

  async function profile(db, athleteId) {
    const a = await db.one('SELECT nickname, share_opt_in, share_activities, onboarded, last_sync_at FROM athletes WHERE id = ?', athleteId);
    if (!a) throw new HttpError(401, 'Not signed in');
    return {
      nickname: a.nickname,
      shareOptIn: a.share_opt_in === 1,
      shareActivities: a.share_activities === 1,
      onboarded: a.onboarded === 1,
      lastSyncAt: a.last_sync_at ? new Date(a.last_sync_at).toISOString() : null,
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
    await next();
  });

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
      return c.json({ error: 'Too many wrong invite codes. Try again in an hour.' }, 429);
    }

    const raw = body(c).inviteCode;
    const code = typeof raw === 'string' ? raw.trim() : '';
    let invited = 0;
    if (code) {
      if (!safeEqual(code.toLowerCase(), config.inviteCode.toLowerCase())) {
        await db.run('INSERT INTO invite_failures (at) VALUES (?)', now);
        return c.json({ error: "That invite code isn't right." }, 403);
      }
      invited = 1;
    }

    const state = randomToken();
    const claim = randomToken();
    await db.run('INSERT INTO pending_logins (state_hash, claim_hash, invited, created_at) VALUES (?, ?, ?, ?)',
      sha256(state), sha256(claim), invited, now);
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
    if (isNew && !pending.invited) {
      try {
        await strava.revokeToken(tokens.access_token);
      } catch (err) {
        log.error(`Revoke after missing invite code failed: ${err.message}`);
      }
      await db.run('DELETE FROM pending_logins WHERE state_hash = ?', stateHash);
      return page(c, 403, 'Invite code needed',
        'First time here? Go back to the app, enter the invite code your friend sent you, then connect again.');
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
    try {
      await sync.syncAthlete(athleteId);
    } catch (err) {
      log.error(`First sync failed: ${err.message}`); // the catch-up will retry
    }

    const claim = getCookie(c, 'pl');
    if (claim && safeEqual(sha256(claim), pending.claim_hash)) {
      await db.run('DELETE FROM pending_logins WHERE state_hash = ?', stateHash);
      dropCookie(c, 'pl');
      await startSession(c, athleteId);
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
    await startSession(c, pending.athlete_id);
    return c.json({ status: 'done' });
  });

  // ---------- App API ----------

  app.get('/api/me', async (c) => c.json(await profile(svc(c).db, c.get('athleteId'))));

  app.post('/api/me', async (c) => {
    const { db } = svc(c);
    const nickname = cleanNickname(body(c).nickname);
    if (!nickname) return c.json({ error: 'Pick a name between 1 and 24 characters.' }, 400);
    // shareActivities is optional (onboarding doesn't send it): left as it is when missing.
    const shareActivities = typeof body(c).shareActivities === 'boolean' ? (body(c).shareActivities ? 1 : 0) : null;
    await db.run(`UPDATE athletes SET nickname = ?, share_opt_in = ?, onboarded = 1,
                    share_activities = COALESCE(?, share_activities) WHERE id = ?`,
      nickname, body(c).shareOptIn === true ? 1 : 0, shareActivities, c.get('athleteId'));
    return c.json(await profile(db, c.get('athleteId')));
  });

  app.get('/api/history', async (c) => {
    const { db, weekly } = svc(c);
    const me = await db.one('SELECT share_opt_in AS sharing FROM athletes WHERE id = ?', c.get('athleteId'));
    if (!me) return c.json({ error: 'Not signed in' }, 401);
    return c.json(await weekly.historyFor(c.get('athleteId'), me.sharing === 1));
  });

  app.get('/api/members', async (c) => {
    const { db, config } = svc(c);
    const result = await listMembers(db, c.get('athleteId'));
    if (!result) return c.json({ error: 'Not signed in' }, 401);
    // Members can see the invite code, to bring in a friend.
    return c.json({ ...result, inviteCode: config.inviteCode });
  });

  // Someone's activities this week, for the People screen. Only between two people who both
  // share their activities (a separate opt-in). Stats only: never titles.
  app.get('/api/members/:key/activities', async (c) => {
    const { db, config } = svc(c);
    const result = await memberActivities(db, {
      viewerId: c.get('athleteId'), key: c.req.param('key'), week: currentWeek(config.timeZone), timeZone: config.timeZone,
    });
    if (result.error) return c.json({ error: result.error }, result.status);
    return c.json(result);
  });

  app.get('/api/leaderboard', async (c) => {
    const { db, config, targets, weekly } = svc(c);
    const viewerId = c.get('athleteId');
    const week = currentWeek(config.timeZone);
    const opts = { week, viewerId, timeZone: config.timeZone };
    const [board, target] = await Promise.all([
      buildLeaderboard(db, { ...opts, sport: c.req.query('sport') }),
      targets.state(viewerId),
    ]);
    if (!board) return c.json({ error: 'Not signed in' }, 401);
    const recap = await weekly.recapFor(viewerId, board.sharing);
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
      const result = (await targets[name](c.get('athleteId'), body(c))) ?? {};
      return c.json({ ...result, ...(await targets.state(c.get('athleteId'))) });
    } catch (err) {
      if (err instanceof TargetError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  };

  app.get('/api/target', async (c) => c.json(await svc(c).targets.state(c.get('athleteId'))));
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
      : 'Something went wrong';
    return c.json({ error: message }, status);
  });

  return app;
}
