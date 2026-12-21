// End-to-end tests: the Worker (src/index.js) runs in Node behind dev/node-host.js, which
// routes like Cloudflare (run_worker_first, public/, _headers), on a D1 shim over SQLite,
// against the mock Strava server. Numbers match docs/09-testing.md.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, insertActivity } from './harness.js';
import { currentWeek } from '../src/time.js';
import { CRON } from '../src/jobs.js';

const TZ = 'Australia/Brisbane';
const INVITE = 'Blue-Otter-42';
const SUBSCRIPTION_ID = 120475;

let ctx; // { mock, env, host, base, db, services, close }
let mock;
let db; // better-sqlite3 handle under the D1 shim
let base;
let week;

before(async () => {
  ctx = await startTestApp({
    BASE_URL: 'http://localhost:3000',
    STRAVA_CLIENT_ID: '12345',
    STRAVA_CLIENT_SECRET: 'secret',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'verify-me',
    STRAVA_SUBSCRIPTION_ID: String(SUBSCRIPTION_ID),
    INVITE_CODE: INVITE,
    LEADERBOARD_TZ: TZ,
  });
  ({ mock, db, base } = ctx);
  week = currentWeek(TZ);
});

after(() => ctx.close());

// ---------- helpers ----------

class Jar {
  cookies = new Map();
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
  store(res) {
    for (const sc of res.headers.getSetCookie()) {
      const [pair, ...attrs] = sc.split(';').map((s) => s.trim());
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const value = pair.slice(i + 1);
      const expires = attrs.find((a) => /^expires=/i.test(a));
      const maxAge = attrs.find((a) => /^max-age=/i.test(a));
      const gone = !value
        || (maxAge && Number(maxAge.split('=')[1]) <= 0)
        || (expires && Date.parse(expires.slice(8)) <= Date.now());
      if (gone) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  has(name) {
    return this.cookies.has(name);
  }
}

async function req(jar, method, urlPath, { json, body, headers = {} } = {}) {
  const h = { ...headers };
  if (jar?.cookies.size) h.Cookie = jar.header();
  if (json !== undefined) {
    h['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  const res = await fetch(base + urlPath, { method, headers: h, body, redirect: 'manual' });
  jar?.store(res);
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* HTML or empty */ }
  return { res, status: res.status, data, text };
}

/** Runs /auth/start with `startJar`, then the callback with `callbackJar` (same jar by default). */
async function signIn(athleteId, { inviteCode = INVITE, startJar = new Jar(), callbackJar = startJar, scope = 'read,activity:read' } = {}) {
  const start = await req(startJar, 'POST', '/auth/start', { json: inviteCode ? { inviteCode } : {} });
  assert.equal(start.status, 200, start.text);
  const state = new URL(start.data.url).searchParams.get('state');
  const qs = new URLSearchParams({ code: `code-${athleteId}`, state, scope });
  const callback = await req(callbackJar, 'GET', `/auth/callback?${qs}`);
  return { start, callback, state, jar: startJar };
}

async function onboard(jar, nickname, shareOptIn) {
  const r = await req(jar, 'POST', '/api/me', { json: { nickname, shareOptIn } });
  assert.equal(r.status, 200, r.text);
  return r.data;
}

const at = (hours) => week.start + hours * 3600 * 1000; // a time inside this week
let nextActivityId = 9_000_000_000;
const newId = () => ++nextActivityId;

function webhook(event) {
  return req(null, 'POST', '/webhook', {
    json: { event_time: Math.floor(Date.now() / 1000), subscription_id: SUBSCRIPTION_ID, updates: {}, ...event },
  });
}

const activityRow = (id) => db.prepare('SELECT * FROM activities WHERE id = ?').get(id);
const athleteRow = (id) => db.prepare('SELECT * FROM athletes WHERE id = ?').get(id);

// ---------- basics ----------

test('healthz and security headers', async () => {
  const r = await req(null, 'GET', '/healthz');
  assert.deepEqual(r.data, { ok: true });
  assert.match(r.res.headers.get('content-security-policy'), /script-src 'self'/);
  assert.equal(r.res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.res.headers.get('referrer-policy'), 'same-origin');
  assert.equal(r.res.headers.get('x-powered-by'), null);
});

test('static files get headers from public/_headers', async () => {
  for (const file of ['/', '/app.js', '/sw.js', '/styles.css', '/manifest.webmanifest']) {
    const r = await req(null, 'GET', file);
    assert.equal(r.status, 200, file);
    assert.equal(r.res.headers.get('cache-control'), 'no-cache', file);
    assert.match(r.res.headers.get('content-security-policy'), /script-src 'self'/, file);
    assert.equal(r.res.headers.get('x-content-type-options'), 'nosniff', file);
  }
  assert.match((await req(null, 'GET', '/')).text, /<canvas id="scene"/);
  assert.equal((await req(null, 'GET', '/_headers')).status, 404);
  assert.equal((await req(null, 'GET', '/../package.json')).status, 404);
});

test('unknown paths: 404 from the Worker', async () => {
  const r = await req(null, 'GET', '/nope');
  assert.equal(r.status, 404);
  assert.match(r.res.headers.get('content-security-policy'), /default-src 'self'/);
});

test('API routes need a session', async () => {
  const r = await req(new Jar(), 'GET', '/api/me');
  assert.equal(r.status, 401);
  assert.deepEqual(r.data, { error: 'Not signed in' });
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
});

// ---------- 1–2 webhook subscription check ----------

test('1. GET /webhook with the correct verify token', async () => {
  const r = await req(null, 'GET', '/webhook?hub.mode=subscribe&hub.challenge=abc123&hub.verify_token=verify-me');
  assert.equal(r.status, 200);
  assert.match(r.res.headers.get('content-type'), /application\/json/);
  assert.deepEqual(r.data, { 'hub.challenge': 'abc123' });
});

test('2. GET /webhook with a wrong token', async () => {
  const r = await req(null, 'GET', '/webhook?hub.mode=subscribe&hub.challenge=abc123&hub.verify_token=nope');
  assert.equal(r.status, 403);
});

// ---------- 3–9 sign-in ----------

test('3. /auth/start with a wrong invite code', async () => {
  const jar = new Jar();
  const r = await req(jar, 'POST', '/auth/start', { json: { inviteCode: 'wrong' } });
  assert.equal(r.status, 403);
  assert.equal(r.data.error, "That room code isn't right.");
  assert.equal(jar.has('pl'), false);
});

test('invite code matching is case-insensitive, and the authorize URL is right', async () => {
  const jar = new Jar();
  const r = await req(jar, 'POST', '/auth/start', { json: { inviteCode: '  blue-otter-42 ' } });
  assert.equal(r.status, 200);
  assert.ok(jar.has('pl'));
  const url = new URL(r.data.url);
  assert.equal(url.searchParams.get('scope'), 'activity:read');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('approval_prompt'), 'auto');
  assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:3000/auth/callback');
  assert.ok(url.searchParams.get('state'));
});

test('4. New athlete signs in without an invite code', async () => {
  const before = mock.calls.revokes.length;
  const { callback } = await signIn(401, { inviteCode: null });
  assert.equal(callback.status, 403);
  assert.match(callback.text, /Room code needed/);
  assert.equal(mock.calls.revokes.length, before + 1);
  assert.equal(mock.calls.revokes.at(-1).athleteId, 401);
  assert.equal(athleteRow(401), undefined);
});

test('5. Sign-in with the same cookie jar', async () => {
  mock.setAthlete(101, 'Sam', 'Kim');
  const { callback, jar } = await signIn(101);
  assert.equal(callback.status, 303);
  assert.equal(callback.res.headers.get('location'), '/');
  assert.ok(jar.has('sid'));
  assert.equal(jar.has('pl'), false);
  const me = await req(jar, 'GET', '/api/me');
  assert.equal(me.status, 200);
  assert.deepEqual(me.data, {
    nickname: 'Sam K.', shareOptIn: false, shareActivities: false, onboarded: false, lastSyncAt: me.data.lastSyncAt,
    room: { id: 1, name: 'Our room', code: 'blue-otter-42' }, // INVITE_CODE's room
    rooms: [{ id: 1, name: 'Our room', current: true }],
  });
  assert.ok(me.data.lastSyncAt);
});

test('6. Callback from a different cookie jar, then /auth/status', async () => {
  const appJar = new Jar();
  const safariJar = new Jar();
  const pendingStatus = await (async () => {
    const start = await req(appJar, 'POST', '/auth/start', { json: { inviteCode: INVITE } });
    const status = await req(appJar, 'GET', '/auth/status');
    assert.equal(status.res.headers.get('cache-control'), 'no-store');
    const state = new URL(start.data.url).searchParams.get('state');
    const cb = await req(safariJar, 'GET', `/auth/callback?code=code-102&state=${state}&scope=read,activity:read`);
    assert.equal(cb.status, 200);
    assert.match(cb.text, /You(&#39;|')re connected/);
    assert.equal(safariJar.has('sid'), false);

    // Opening the callback again shows "You're connected" too.
    const again = await req(safariJar, 'GET', `/auth/callback?code=code-102&state=${state}&scope=read,activity:read`);
    assert.equal(again.status, 200);
    assert.match(again.text, /connected/);
    return status.data.status;
  })();
  assert.equal(pendingStatus, 'pending');

  const done = await req(appJar, 'GET', '/auth/status');
  assert.deepEqual(done.data, { status: 'done' });
  assert.ok(appJar.has('sid'));
  assert.equal(appJar.has('pl'), false);
  assert.equal((await req(appJar, 'GET', '/api/me')).status, 200);

  // 7. /auth/status called again after done
  const after = await req(appJar, 'GET', '/auth/status');
  assert.deepEqual(after.data, { status: 'none' });
});

test('7. /auth/status with a claim that was already used', async () => {
  const appJar = new Jar();
  const start = await req(appJar, 'POST', '/auth/start', { json: { inviteCode: INVITE } });
  const claim = appJar.cookies.get('pl');
  const state = new URL(start.data.url).searchParams.get('state');
  await req(new Jar(), 'GET', `/auth/callback?code=code-102&state=${state}&scope=activity:read`);
  assert.equal((await req(appJar, 'GET', '/auth/status')).data.status, 'done');
  // Replaying the old claim cookie doesn't give out a second session.
  const replayJar = new Jar();
  replayJar.cookies.set('pl', claim);
  const replay = await req(replayJar, 'GET', '/auth/status');
  assert.equal(replay.data.status, 'expired');
  assert.equal(replayJar.has('sid'), false);
});

test('8. Returning athlete signs in without a code', async () => {
  const first = await signIn(103);
  await onboard(first.jar, 'Robin', true);
  const again = await signIn(103, { inviteCode: null });
  assert.equal(again.callback.status, 303);
  const me = await req(again.jar, 'GET', '/api/me');
  assert.equal(me.data.nickname, 'Robin');
  assert.equal(me.data.shareOptIn, true);
  assert.equal(me.data.onboarded, true);
});

test('9. Callback with scope=read only', async () => {
  const { callback } = await signIn(104, { scope: 'read' });
  assert.equal(callback.status, 400);
  assert.match(callback.text, /Activity access needed/);
  assert.equal(athleteRow(104), undefined);
});

test('callback edge cases: cancelled, missing params, unknown state', async () => {
  const cancelled = await req(null, 'GET', '/auth/callback?error=access_denied&state=x');
  assert.equal(cancelled.status, 400);
  assert.match(cancelled.text, /Connection cancelled/);
  const missing = await req(null, 'GET', '/auth/callback?state=x');
  assert.equal(missing.status, 400);
  assert.match(missing.text, /Something went wrong/);
  const unknown = await req(null, 'GET', '/auth/callback?code=code-1&state=nope&scope=activity:read');
  assert.equal(unknown.status, 400);
  assert.match(unknown.text, /Link expired/);
});

test('callback page escapes HTML and keeps the CSP', async () => {
  const r = await req(null, 'GET', '/auth/callback?error=access_denied');
  assert.match(r.res.headers.get('content-security-policy'), /default-src 'self'/);
  assert.doesNotMatch(r.text, /<script/);
});

// ---------- 10–11 leaderboard ----------

test('10. Two athletes, only one opts in', async () => {
  const a = await signIn(201);
  const b = await signIn(202);
  await onboard(a.jar, 'Sharer', true);
  await onboard(b.jar, 'Private', false);

  const seenByA = (await req(a.jar, 'GET', '/api/leaderboard')).data;
  assert.equal(seenByA.sharing, true);
  const nicknames = seenByA.entries.map((e) => e.nickname);
  assert.ok(nicknames.includes('Sharer'));
  assert.ok(!nicknames.includes('Private'));
  assert.equal(seenByA.entries.find((e) => e.nickname === 'Sharer').isYou, true);
  for (const e of seenByA.entries) {
    assert.match(e.key, /^[0-9a-f]{12}$/);
    assert.equal('athleteId' in e, false);
  }

  const seenByB = (await req(b.jar, 'GET', '/api/leaderboard')).data;
  assert.equal(seenByB.sharing, false);
  assert.deepEqual(seenByB.entries, []);
  assert.equal(seenByB.me.nickname, 'Private');
  assert.equal(seenByB.week.timeZone, 'UTC'); // wall-clock times, written as UTC
  assert.equal(seenByB.week.start, new Date(week.start + 10 * 3600_000).toISOString());
  assert.equal(seenByB.week.closesAt, new Date(week.end).toISOString());
});

test('11. Run and walk filters, rides ignored, last week', async () => {
  const id = 301;
  mock.addActivity({ id: newId(), athleteId: id, start: at(2), sportType: 'Run', distance: 5000, name: 'Run A' });
  mock.addActivity({ id: newId(), athleteId: id, start: at(30), sportType: 'TrailRun', distance: 7000, name: 'Run B' });
  mock.addActivity({ id: newId(), athleteId: id, start: at(50), sportType: 'Walk', distance: 3000, name: 'Walk' });
  mock.addActivity({ id: newId(), athleteId: id, start: at(60), sportType: 'Ride', distance: 30000, name: 'Ride' });
  mock.addActivity({ id: newId(), athleteId: id, start: week.start - 24 * 3600 * 1000, sportType: 'Run', distance: 99000 });
  const { jar } = await signIn(id);
  await onboard(jar, 'Filter', true);

  const all = (await req(jar, 'GET', '/api/leaderboard?sport=all')).data;
  assert.equal(all.me.activities, 3); // the ride isn't counted (or stored)
  assert.equal(all.me.distance, 15000);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM activities WHERE sport_type = 'Ride'").get().n, 0);
  assert.equal('elevation' in all.me, false);

  const run = (await req(jar, 'GET', '/api/leaderboard?sport=run')).data;
  assert.equal(run.sport, 'run');
  assert.equal(run.me.activities, 2);
  assert.equal(run.me.distance, 12000);
  assert.equal(run.myActivities.length, 2);
  assert.equal(run.myActivities[0].name, 'Run B'); // newest first
  assert.equal(typeof run.myActivities[0].id, 'string');
  assert.match(run.myActivities[0].url, /^https:\/\/www\.strava\.com\/activities\/\d+$/);

  const walk = (await req(jar, 'GET', '/api/leaderboard?sport=walk')).data;
  assert.equal(walk.me.activities, 1);
  assert.equal(walk.me.distance, 3000);

  const bogus = (await req(jar, 'GET', '/api/leaderboard?sport=bogus')).data;
  assert.equal(bogus.sport, 'all');

  // Entries for people with no activities still show, with zeros.
  const zero = all.entries.find((e) => e.nickname === 'Sharer');
  assert.equal(zero.activities, 0);
});

// ---------- 12–16 webhooks ----------

test('12–14. Webhook create, update to private, delete', async () => {
  const athleteId = 501;
  const { jar } = await signIn(athleteId);
  await onboard(jar, 'Hooky', true);

  const id = newId();
  mock.addActivity({ id, athleteId, start: at(3), distance: 4321 });
  const r = await webhook({ object_type: 'activity', aspect_type: 'create', object_id: id, owner_id: athleteId });
  assert.equal(r.status, 200);
  await ctx.host.idle();
  assert.equal(activityRow(id)?.distance, 4321); // 12

  mock.updateActivity(id, { private: true });
  await webhook({ object_type: 'activity', aspect_type: 'update', object_id: id, owner_id: athleteId, updates: { private: 'true' } });
  await ctx.host.idle();
  assert.equal(activityRow(id), undefined); // 13

  mock.updateActivity(id, { private: false });
  await webhook({ object_type: 'activity', aspect_type: 'create', object_id: id, owner_id: athleteId });
  await ctx.host.idle();
  assert.ok(activityRow(id));
  await webhook({ object_type: 'activity', aspect_type: 'create', object_id: id, owner_id: athleteId }); // duplicate is fine
  await ctx.host.idle();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM activities WHERE id = ?').get(id).n, 1);

  // Changing the type to Ride removes it from the board.
  mock.updateActivity(id, { sport_type: 'Ride', type: 'Ride' });
  await webhook({ object_type: 'activity', aspect_type: 'update', object_id: id, owner_id: athleteId, updates: { type: 'Ride' } });
  await ctx.host.idle();
  assert.equal(activityRow(id), undefined);
  mock.updateActivity(id, { sport_type: 'Run', type: 'Run' });
  await webhook({ object_type: 'activity', aspect_type: 'update', object_id: id, owner_id: athleteId, updates: { type: 'Run' } });
  await ctx.host.idle();
  assert.ok(activityRow(id));

  // A forged delete (the activity is still on Strava) is ignored.
  await webhook({ object_type: 'activity', aspect_type: 'delete', object_id: id, owner_id: athleteId });
  await ctx.host.idle();
  assert.ok(activityRow(id));

  mock.removeActivity(id);
  await webhook({ object_type: 'activity', aspect_type: 'delete', object_id: id, owner_id: athleteId });
  await ctx.host.idle();
  assert.equal(activityRow(id), undefined); // 14
});

test('webhook: last week activity, 404 on fetch, unknown owner', async () => {
  const athleteId = 502;
  await signIn(athleteId);

  const old = newId();
  mock.addActivity({ id: old, athleteId, start: week.start - 3600 * 1000 });
  await webhook({ object_type: 'activity', aspect_type: 'create', object_id: old, owner_id: athleteId });
  await ctx.host.idle();
  assert.equal(activityRow(old), undefined);

  const gone = newId();
  insertActivity(db, {
    id: gone, athleteId, name: 'x', sportType: 'Run', startDate: at(1), distance: 1, movingTime: 1, fetchedAt: Date.now(),
  });
  await webhook({ object_type: 'activity', aspect_type: 'update', object_id: gone, owner_id: athleteId });
  await ctx.host.idle();
  assert.equal(activityRow(gone), undefined);

  const before = mock.calls.gets.length;
  await webhook({ object_type: 'activity', aspect_type: 'create', object_id: newId(), owner_id: 999999 });
  await ctx.host.idle();
  assert.equal(mock.calls.gets.length, before);
});

test('15. Webhook athlete authorized false', async () => {
  const athleteId = 503;
  mock.addActivity({ id: newId(), athleteId, start: at(4) });
  const { jar } = await signIn(athleteId);
  assert.equal((await req(jar, 'GET', '/api/me')).status, 200);
  const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE athlete_id = ?`).get(athleteId).n;
  assert.equal(count('activities'), 1);

  // A forged event (Strava still accepts their tokens) deletes nothing.
  await webhook({ object_type: 'athlete', aspect_type: 'update', object_id: athleteId, owner_id: athleteId, updates: { authorized: 'false' } });
  await ctx.host.idle();
  assert.ok(athleteRow(athleteId));
  assert.equal(count('activities'), 1);

  // They really revoke the app in Strava: now the event is confirmed and everything goes.
  mock.deauthorize(athleteId);
  await webhook({ object_type: 'athlete', aspect_type: 'update', object_id: athleteId, owner_id: athleteId, updates: { authorized: 'false' } });
  await ctx.host.idle();
  assert.equal(athleteRow(athleteId), undefined);
  assert.equal(count('activities'), 0);
  assert.equal(count('sessions'), 0);
  assert.equal((await req(jar, 'GET', '/api/me')).status, 401);
});

test('16. Webhook with a wrong subscription_id', async () => {
  const athleteId = 504;
  await signIn(athleteId);
  const id = newId();
  mock.addActivity({ id, athleteId, start: at(5) });
  const r = await webhook({ object_type: 'activity', aspect_type: 'create', object_id: id, owner_id: athleteId, subscription_id: 1 });
  assert.equal(r.status, 200);
  await ctx.host.idle();
  assert.equal(activityRow(id), undefined);
});

// ---------- 17–18 sync ----------

test('17. Expired token in DB, then /api/sync', async () => {
  const athleteId = 601;
  const { jar } = await signIn(athleteId);
  const before = athleteRow(athleteId);
  db.prepare('UPDATE athletes SET expires_at = ?, last_sync_at = NULL WHERE id = ?')
    .run(Math.floor(Date.now() / 1000) - 60, athleteId);
  mock.addActivity({ id: newId(), athleteId, start: at(6) });

  const refreshes = mock.calls.refreshes.filter((id) => id === athleteId).length;
  const r = await req(jar, 'POST', '/api/sync', { json: {} });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(r.data, { ok: true, activities: 1 });
  assert.equal(mock.calls.refreshes.filter((id) => id === athleteId).length, refreshes + 1);
  const afterRow = athleteRow(athleteId);
  assert.notEqual(afterRow.access_token, before.access_token);
  assert.notEqual(afterRow.refresh_token, before.refresh_token);
  assert.ok(afterRow.expires_at > Date.now() / 1000);
});

test('concurrent invocations share one token refresh (D1 lease)', async () => {
  const athleteId = 602;
  await signIn(athleteId);
  db.prepare('UPDATE athletes SET expires_at = 0 WHERE id = ?').run(athleteId);
  const refreshes = mock.calls.refreshes.filter((id) => id === athleteId).length;
  // Separate services objects share nothing in memory, like separate Worker invocations.
  const counts = await Promise.all([1, 2, 3].map(() => ctx.services().sync.syncAthlete(athleteId)));
  assert.deepEqual(counts, [0, 0, 0]);
  assert.equal(mock.calls.refreshes.filter((id) => id === athleteId).length, refreshes + 1);
  const row = athleteRow(athleteId);
  assert.equal(row.refresh_lock_until, null); // the lease is released
  assert.ok(row.expires_at > Date.now() / 1000);
});

test('a stale refresh lease is taken over', async () => {
  const athleteId = 604;
  await signIn(athleteId);
  db.prepare('UPDATE athletes SET expires_at = 0, refresh_lock_until = ? WHERE id = ?').run(Date.now() - 1, athleteId);
  const token = await ctx.services().strava.accessToken(athleteId);
  assert.equal(token, athleteRow(athleteId).access_token);
  assert.equal(athleteRow(athleteId).refresh_lock_until, null);
});

test('18. /api/sync twice within 60 s', async () => {
  const { jar } = await signIn(603);
  db.prepare('UPDATE athletes SET last_sync_at = NULL WHERE id = ?').run(603);
  assert.equal((await req(jar, 'POST', '/api/sync', { json: {} })).status, 200);
  const second = await req(jar, 'POST', '/api/sync', { json: {} });
  assert.equal(second.status, 429);
  assert.equal(second.data.error, 'Already up to date.');
  assert.ok(second.data.retryAfter > 0 && second.data.retryAfter <= 60);
});

// ---------- 19–22 hardening ----------

test('19. POST /api/me with text/plain', async () => {
  const { jar } = await signIn(701);
  const r = await req(jar, 'POST', '/api/me', {
    body: JSON.stringify({ nickname: 'x', shareOptIn: true }),
    headers: { 'Content-Type': 'text/plain' },
  });
  assert.equal(r.status, 415);
  assert.deepEqual(r.data, { error: 'Expected JSON' });
  const start = await req(new Jar(), 'POST', '/auth/start', { body: '{}', headers: { 'Content-Type': 'text/plain' } });
  assert.equal(start.status, 415);
});

test('20. POST /api/me with a bad nickname', async () => {
  const { jar } = await signIn(702);
  for (const nickname of ['x'.repeat(25), '', '    ', 42]) {
    const r = await req(jar, 'POST', '/api/me', { json: { nickname, shareOptIn: true } });
    assert.equal(r.status, 400);
    assert.equal(r.data.error, 'Pick a name between 1 and 24 characters.');
  }
  const ok = await req(jar, 'POST', '/api/me', { json: { nickname: '  Sam    the  Man ', shareOptIn: 'yes' } });
  assert.equal(ok.data.nickname, 'Sam the Man');
  assert.equal(ok.data.shareOptIn, false); // only exactly true opts in
  assert.equal(ok.data.onboarded, true);
});

test('body over 10 kB is refused', async () => {
  const { jar } = await signIn(703);
  const r = await req(jar, 'POST', '/api/me', { json: { nickname: 'x', pad: 'y'.repeat(11 * 1024) } });
  assert.equal(r.status, 413);
});

test('logout ends only this session', async () => {
  const a = await signIn(704);
  const b = await signIn(704);
  const r = await req(a.jar, 'POST', '/api/logout', { json: {} });
  assert.deepEqual(r.data, { ok: true });
  assert.equal(a.jar.has('sid'), false);
  assert.equal((await req(a.jar, 'GET', '/api/me')).status, 401);
  assert.equal((await req(b.jar, 'GET', '/api/me')).status, 200);
  assert.ok(athleteRow(704));
});

test('21. /api/disconnect', async () => {
  const athleteId = 705;
  const { jar } = await signIn(athleteId);
  const token = athleteRow(athleteId).access_token;
  const r = await req(jar, 'POST', '/api/disconnect', { json: {} });
  assert.deepEqual(r.data, { ok: true });
  const revoke = mock.calls.revokes.at(-1);
  assert.equal(revoke.token, token);
  assert.equal(revoke.auth, `Basic ${Buffer.from('12345:secret').toString('base64')}`);
  assert.equal(athleteRow(athleteId), undefined);
  assert.equal(jar.has('sid'), false);
});

test('22. purge() removes old data', async () => {
  const athleteId = 801;
  await signIn(athleteId);
  const old = newId();
  const lastWeek = newId();
  const fresh = newId();
  const now = Date.now();
  const row = (id, startDate, fetchedAt) => ({
    id, athleteId, name: '', sportType: 'Run', startDate, distance: 1, movingTime: 1, fetchedAt,
  });
  insertActivity(db, row(old, at(1), now - 8 * 24 * 3600 * 1000));
  insertActivity(db, row(lastWeek, week.start - 1000, now));
  insertActivity(db, row(fresh, at(1), now));
  db.prepare('INSERT INTO pending_logins (state_hash, claim_hash, invited, created_at) VALUES (?, ?, 0, ?)')
    .run('old-state', 'old-claim', now - 16 * 60 * 1000);

  db.prepare('INSERT INTO invite_failures (at) VALUES (?)').run(now - 2 * 3600 * 1000);

  await ctx.host.scheduled(CRON);
  assert.equal(activityRow(old), undefined);
  assert.equal(activityRow(lastWeek), undefined);
  assert.ok(activityRow(fresh));
  assert.equal(db.prepare("SELECT * FROM pending_logins WHERE state_hash = 'old-state'").get(), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invite_failures WHERE at < ?').get(now - 3600 * 1000).n, 0);
});

test('catch-up syncs athletes oldest first, within the budget, and carries on after errors', async () => {
  const athleteId = 802;
  await signIn(athleteId);
  const id = newId();
  mock.addActivity({ id, athleteId, start: at(7) });
  // Break one athlete's tokens so its sync fails.
  await signIn(803);
  db.prepare("UPDATE athletes SET access_token = 'bad', refresh_token = 'bad', expires_at = 0 WHERE id = 803").run();
  // Everyone is due; 803 and 802 the most.
  db.prepare('UPDATE athletes SET last_sync_at = ?').run(Date.now() - 7 * 3600 * 1000);
  db.prepare('UPDATE athletes SET last_sync_at = 1 WHERE id IN (802, 803)').run();
  const due = db.prepare('SELECT COUNT(*) AS n FROM athletes').get().n;
  assert.ok(due > 5, 'enough athletes to need more than one run');

  const svc = ctx.services();
  const first = await svc.sync.reconcileSome({ budget: 35 });
  assert.ok(first.failed >= 1);
  assert.ok(first.ok >= 1);
  assert.ok(first.left > 0, 'stops when the budget is used');
  assert.ok(svc.db.budget.used <= 35, `used ${svc.db.budget.used}`);
  assert.ok(activityRow(id));

  // Later runs carry on with the rest (803 keeps failing; everyone else gets synced).
  for (let i = 0; i < 20; i++) {
    const next = await ctx.services().sync.reconcileSome({ budget: 35 });
    if (next.left === 0) break;
  }
  const stale = db.prepare('SELECT COUNT(*) AS n FROM athletes WHERE id != 803 AND last_sync_at < ?')
    .get(Date.now() - 6 * 3600 * 1000).n;
  assert.equal(stale, 0);

  // The cron runs the same thing.
  await ctx.host.scheduled(CRON);
});

test('lockout after 20 wrong invite codes', async () => {
  let last;
  for (let i = 0; i < 25; i++) {
    last = await req(null, 'POST', '/auth/start', { json: { inviteCode: `wrong-${i}` } });
  }
  assert.equal(last.status, 429);
  const right = await req(null, 'POST', '/auth/start', { json: { inviteCode: INVITE } });
  assert.equal(right.status, 429);
});
