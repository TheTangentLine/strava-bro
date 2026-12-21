// Weekly recap, target streaks and overtake notifications, end to end. A mock push
// service records what the Worker sends; messages are decrypted here with node:crypto
// (independently of src/push.js) and the VAPID signature is checked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { startTestApp } from './harness.js';
import { currentWeek } from '../src/time.js';
import { CRON } from '../src/jobs.js';
import { b64url, cleanSubscription } from '../src/push.js';

const TZ = 'Australia/Brisbane';
/** Weeks are stored as Monday 00:00 on a wall clock, written as UTC. Brisbane is 10 hours ahead. */
const stored = (w) => w.start + 10 * 3600_000;
let ctx;
let pushServer;
let pushBase;
const pushed = []; // { path, headers, body }
const pushStatus = new Map(); // path → status to answer with (default 201)
let vapidPublic;
let week;
let prev;
const KM = 1000;

before(async () => {
  pushServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    pushed.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(pushStatus.get(req.url) ?? 201);
    res.end();
  });
  await new Promise((r) => pushServer.listen(0, '127.0.0.1', r));
  pushBase = `http://127.0.0.1:${pushServer.address().port}`;

  const keys = await crypto.webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
  vapidPublic = b64url.encode(await crypto.webcrypto.subtle.exportKey('raw', keys.publicKey));
  const { d } = await crypto.webcrypto.subtle.exportKey('jwk', keys.privateKey);

  ctx = await startTestApp({
    BASE_URL: 'http://localhost:3000',
    STRAVA_CLIENT_ID: '1',
    STRAVA_CLIENT_SECRET: 's',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'v',
    INVITE_CODE: 'code',
    LEADERBOARD_TZ: TZ,
    VAPID_PUBLIC_KEY: vapidPublic,
    VAPID_PRIVATE_KEY: d,
    PUSH_ALLOWED_HOSTS: new URL(pushBase).host,
  });
  week = currentWeek(TZ);
  prev = currentWeek(TZ, week.start - 1);
});

after(async () => {
  await ctx.close();
  await new Promise((r) => pushServer.close(r));
});

// ---------- helpers ----------

async function member(id, nickname, shareOptIn = true) {
  const start = await fetch(`${ctx.base}/auth/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inviteCode: 'code' }),
  });
  const pl = start.headers.getSetCookie().find((c) => c.startsWith('pl=')).split(';')[0];
  const state = new URL((await start.json()).url).searchParams.get('state');
  const cb = await fetch(`${ctx.base}/auth/callback?code=code-${id}&state=${state}&scope=activity:read`, {
    headers: { Cookie: pl }, redirect: 'manual',
  });
  const sid = cb.headers.getSetCookie().find((c) => c.startsWith('sid=')).split(';')[0];
  const call = async (method, p, json) => {
    const res = await fetch(ctx.base + p, {
      method,
      headers: { Cookie: sid, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  await call('POST', '/api/me', { nickname, shareOptIn });
  return call;
}

/** A fake browser push subscription, with the private key to read what's sent to it. */
function device(path) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16);
  return {
    ecdh,
    auth,
    path,
    subscription: {
      endpoint: pushBase + path,
      keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    },
  };
}

const hkdf = (salt, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

/** RFC 8291 decryption, written against node:crypto rather than reusing src/push.js. */
function decrypt(dev, body) {
  const salt = body.subarray(0, 16);
  assert.equal(body.readUInt32BE(16), 4096);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ciphertext = body.subarray(21 + idlen);
  const shared = dev.ecdh.computeSecret(asPublic);
  const ikm = hkdf(dev.auth, shared, Buffer.concat([Buffer.from('WebPush: info\0'), dev.ecdh.getPublicKey(), asPublic]), 32);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ciphertext.subarray(-16));
  const plain = Buffer.concat([d.update(ciphertext.subarray(0, -16)), d.final()]);
  let end = plain.length - 1;
  while (plain[end] === 0) end--;
  assert.equal(plain[end], 2, 'last-record delimiter');
  return JSON.parse(plain.subarray(0, end).toString());
}

function verifyVapid(headers, endpoint) {
  const m = /^vapid t=([^,]+), k=(.+)$/.exec(headers.authorization);
  assert.ok(m, headers.authorization);
  assert.equal(m[2], vapidPublic);
  const [h, p, sig] = m[1].split('.');
  const pub = Buffer.from(m[2], 'base64url');
  const key = crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') },
    format: 'jwk',
  });
  assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${p}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
  const claims = JSON.parse(Buffer.from(p, 'base64url'));
  assert.equal(claims.aud, new URL(endpoint).origin);
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp < Date.now() / 1000 + 24 * 3600 + 60);
  assert.equal(claims.sub, 'http://localhost:3000');
}

let nextId = 7_000_000_000;
async function addViaWebhook(athleteId, distance, start = week.start + 3600_000) {
  const id = ++nextId;
  ctx.mock.addActivity({ id, athleteId, start, sportType: 'Run', distance, movingTime: distance * 0.36 }); // pace 6
  await fetch(`${ctx.base}/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ object_type: 'activity', aspect_type: 'create', object_id: id, owner_id: athleteId, updates: {} }),
  });
  await ctx.host.idle();
}
const pushesTo = (dev) => pushed.filter((x) => x.path === dev.path);

// ---------- tests ----------

let ann, ben, cy, annPhone, benPhone;

test('setup: Ann and Ben share, Cy does not', async () => {
  ann = await member(11, 'Ann');
  ben = await member(12, 'Ben');
  cy = await member(13, 'Cy', false);
  annPhone = device('/ann-phone');
  benPhone = device('/ben-phone');
});

test('the first cron ever only marks the current week (nothing to recap yet)', async () => {
  await ctx.host.scheduled(CRON);
  const row = ctx.db.prepare("SELECT value FROM app_state WHERE key = 'recap_week'").get();
  assert.equal(Number(row.value), stored(week));
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM weekly_results').get().n, 0);
});

test('push settings and subscribing', async () => {
  const info = await ann('GET', '/api/push');
  assert.deepEqual(info.data, { enabled: true, publicKey: vapidPublic, devices: 0 });

  const evil = await ann('POST', '/api/push/subscribe', { ...annPhone.subscription, endpoint: 'https://evil.example/x' });
  assert.equal(evil.status, 400);
  const badKey = await ann('POST', '/api/push/subscribe', { ...annPhone.subscription, keys: { p256dh: 'abc', auth: 'x' } });
  assert.equal(badKey.status, 400);

  assert.equal((await ann('POST', '/api/push/subscribe', annPhone.subscription)).status, 200);
  assert.equal((await ann('POST', '/api/push/subscribe', annPhone.subscription)).status, 200); // again: no duplicate
  assert.equal((await ann('GET', '/api/push')).data.devices, 1);
});

test('test notification: encrypted, VAPID-signed, readable by the device', async () => {
  const r = await ann('POST', '/api/push/test', {});
  assert.deepEqual(r.data, { ok: true, delivered: true });
  const [msg] = pushesTo(annPhone);
  assert.equal(msg.headers['content-encoding'], 'aes128gcm');
  assert.equal(msg.headers['content-type'], 'application/octet-stream');
  assert.ok(Number(msg.headers.ttl) > 0);
  verifyVapid(msg.headers, annPhone.subscription.endpoint);
  assert.equal(decrypt(annPhone, msg.body).title, 'Notifications are on');
});

test('overtake: Ann hears when Ben passes her, once, and only from people who share', async () => {
  await addViaWebhook(11, 3 * KM); // Ann 3 km
  await addViaWebhook(12, 2 * KM); // Ben 2 km: still behind
  const before = pushesTo(annPhone).length;
  assert.equal(pushesTo(annPhone).length, before);

  await addViaWebhook(12, 2 * KM); // Ben 4 km: passes Ann
  const sent = pushesTo(annPhone);
  assert.equal(sent.length, before + 1);
  const msg = decrypt(annPhone, sent.at(-1).body);
  assert.equal(msg.title, 'Ben passed you');
  assert.match(msg.body, /Ben: 8\.4 Sweat · You: 6\.2 Sweat this week/);
  assert.equal(sent.at(-1).headers.topic, 'overtake');

  await addViaWebhook(13, 10 * KM); // Cy doesn't share: nobody is told
  await addViaWebhook(12, 1 * KM); // Ben again, within the quiet period: not again
  assert.equal(pushesTo(annPhone).length, before + 1);
});

test('a device the push service says is gone (410) is removed', async () => {
  pushStatus.set(benPhone.path, 410);
  await ben('POST', '/api/push/subscribe', benPhone.subscription);
  await addViaWebhook(11, 3 * KM); // Ann 6 km passes Ben (5 km)
  assert.equal(pushesTo(benPhone).length, 1);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE athlete_id = 12').get().n, 0);
  pushStatus.delete(benPhone.path);
  await ben('POST', '/api/push/subscribe', benPhone.subscription);
});

test('Monday: the week closes once, with a recap, streaks and notifications', async () => {
  // Pretend last week was the one being tracked, with a 25 Sweat target.
  ctx.db.prepare("UPDATE app_state SET value = ? WHERE key = 'recap_week'").run(String(stored(prev)));
  ctx.db.prepare("DELETE FROM targets").run();
  ctx.db.prepare("INSERT INTO targets (metric, value, sweat_value, proposed_by, status, created_at, decided_at) VALUES ('distance', 25, 25, 11, 'active', 0, 0)").run();
  ctx.db.prepare('UPDATE room_members SET joined_at = ?').run(prev.start - 1000);
  ctx.db.prepare('UPDATE room_members SET target_streak = 2 WHERE athlete_id = 11').run();
  ctx.db.prepare('UPDATE room_members SET target_streak = 4 WHERE athlete_id = 12').run();
  const add = ctx.db.prepare(`INSERT INTO activities (id, athlete_id, name, sport_type, start_date, distance, moving_time, fetched_at)
                              VALUES (?, ?, '', 'Run', ?, ?, 3600, ?)`);
  add.run(++nextId, 11, prev.start + 3600_000, 12 * KM, Date.now()); // 12 km in 60 min: 28.8 Sweat
  add.run(++nextId, 12, prev.start + 7200_000, 6 * KM, Date.now());  // 6 km in 60 min: 7.2 Sweat
  const sentBefore = pushed.length;

  // Monday 01:00. Both crons fire at minute 0: only one may close the week.
  const monday = week.start + 3600_000;
  await Promise.all([ctx.host.scheduled(CRON, monday), ctx.host.scheduled(CRON, monday)]);

  const streak = (id) => ctx.db.prepare('SELECT target_streak AS s FROM room_members WHERE athlete_id = ?').get(id).s;
  assert.equal(streak(11), 3);
  assert.equal(streak(12), 0);
  assert.equal(streak(13), 0);
  const results = ctx.db.prepare('SELECT * FROM weekly_results ORDER BY athlete_id').all();
  assert.deepEqual(results.map((r) => [r.athlete_id, r.distance, r.sweat.toFixed(1), r.target_sweat, r.hit]),
    [[11, 12000, '28.8', 25, 1], [12, 6000, '7.2', 25, 0], [13, 0, '0.0', 25, 0]]);
  // Last week's activities are gone (purged right after the close).
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM activities WHERE start_date < ?').get(week.start).n, 0);

  const annMsg = decrypt(annPhone, pushesTo(annPhone).at(-1).body);
  assert.equal(annMsg.title, 'Last week');
  assert.match(annMsg.body, /You won with 28\.8 Sweat! 1 of 2 hit 25 Sweat, you too\. 3-week streak\./);
  const benMsg = decrypt(benPhone, pushesTo(benPhone).at(-1).body);
  assert.match(benMsg.body, /Ann won with 28\.8 Sweat\. You: 2nd, 7\.2 Sweat\. 1 of 2 hit 25 Sweat\./);
  assert.equal(pushed.length - sentBefore, 2);

  // Running again changes nothing.
  await ctx.host.scheduled(CRON, monday + 3600_000);
  assert.equal(streak(11), 3);
  assert.equal(pushed.length - sentBefore, 2);
});

test('the "Last week" card on the board', async () => {
  const a = (await ann('GET', '/api/leaderboard')).data;
  assert.equal(a.recap.week.start, new Date(stored(prev)).toISOString());
  assert.deepEqual(a.recap.target, { sweat: 25 });
  assert.deepEqual(a.recap.winners.map((w) => [w.nickname, w.isYou]), [['Ann', true]]);
  assert.equal(a.recap.members, 2);
  assert.equal(a.recap.reached, 1);
  assert.deepEqual({ ...a.recap.you, sweat: a.recap.you.sweat.toFixed(1) },
    { distance: 12000, movingTime: 3600, sweat: '28.8', activities: 1, rank: 1, hit: true });
  assert.equal(a.me.streak, 3);
  assert.equal(a.entries.find((e) => e.isYou).streak, 3);

  const b = (await ben('GET', '/api/leaderboard')).data;
  assert.equal(b.recap.you.rank, 2);
  assert.equal(b.recap.you.hit, false);

  // Cy doesn't share: no names, only their own week.
  const c = (await cy('GET', '/api/leaderboard')).data;
  assert.deepEqual(c.recap.winners, []);
  assert.equal(c.recap.members, null);
  assert.equal(c.recap.you.rank, null);
});

test('winners: the Monday close records who won and who hit the target, for people who shared', async () => {
  const rows = ctx.db.prepare('SELECT * FROM season_weeks ORDER BY athlete_id').all();
  // Cy didn't share, so has no row.
  assert.deepEqual(rows.map((r) => [r.athlete_id, r.week_start, r.won, r.hit]), [[11, stored(prev), 1, 1], [12, stored(prev), 0, 0]]);

  const a = await ann('GET', '/api/history');
  assert.equal(a.status, 200);
  assert.equal(a.data.sharing, true);
  assert.deepEqual(a.data.weeks, [{
    start: new Date(stored(prev)).toISOString(),
    end: new Date(stored(week)).toISOString(),
    winners: [{ key: a.data.tally[0].key, nickname: 'Ann', isYou: true }],
    hadWinner: true,
    members: 2,
    reached: 1,
    you: { won: true, hit: true },
  }]);
  assert.deepEqual(a.data.tally.map((t) => [t.nickname, t.isYou, t.rank, t.wins, t.hits, t.weeks]),
    [['Ann', true, 1, 1, 1, 1], ['Ben', false, 2, 0, 0, 1]]);

  // People who don't share see nobody.
  assert.deepEqual((await cy('GET', '/api/history')).data, { sharing: false, weeks: [], tally: [] });
  assert.equal((await fetch(`${ctx.base}/api/history`)).status, 401);
});

test('winners: all-time tally with ties, newest week first, people who stopped sharing are not named', async () => {
  const { weekly } = ctx.services();
  const ins = ctx.db.prepare('INSERT INTO season_weeks (week_start, season, room_id, athlete_id, won, hit) VALUES (?, ?, 1, ?, ?, ?)');
  const saved = ctx.db.prepare('SELECT * FROM season_weeks').all();
  ctx.db.prepare('DELETE FROM season_weeks').run();
  const w1 = stored(currentWeek(TZ, Date.UTC(2025, 2, 5))); // years apart: nothing resets
  const w2 = stored(currentWeek(TZ, Date.UTC(2026, 2, 5)));
  ins.run(w1, 2025, 11, 1, null); ins.run(w1, 2025, 12, 0, null);
  ins.run(w2, 2026, 11, 0, 1); ins.run(w2, 2026, 12, 1, 1); ins.run(w2, 2026, 13, 0, 0);

  const h = await weekly.historyFor(11, 1, true);
  assert.deepEqual(h.weeks.map((w) => [w.start, w.winners.map((p) => p.nickname), w.reached, w.members]),
    [[new Date(w2).toISOString(), ['Ben'], 2, 3], [new Date(w1).toISOString(), ['Ann'], null, 2]]);
  // Ann and Ben: one win each and one week on target each: same rank. Cy doesn't share now: not listed.
  assert.deepEqual(h.tally.map((t) => [t.nickname, t.rank, t.wins, t.hits]), [['Ann', 1, 1, 1], ['Ben', 1, 1, 1]]);

  // If Ben stops sharing, his win stays recorded but he isn't named.
  ctx.db.prepare('UPDATE room_members SET share_opt_in = 0 WHERE athlete_id = 12').run();
  const h2 = await weekly.historyFor(11, 1, true);
  assert.deepEqual(h2.weeks[0].winners, []);
  assert.equal(h2.weeks[0].hadWinner, true);
  assert.deepEqual(h2.tally.map((t) => t.nickname), ['Ann']);
  ctx.db.prepare('UPDATE room_members SET share_opt_in = 1 WHERE athlete_id = 12').run();

  // Old weeks aren't purged.
  await ctx.services().sync.purge();
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM season_weeks').get().n, 5);

  ctx.db.prepare('DELETE FROM season_weeks').run();
  for (const r of saved) ins.run(r.week_start, r.season, r.athlete_id, r.won, r.hit);
});

test('People: everyone onboarded, names and sharing only; streaks only between people who share', async () => {
  // Someone who signed in but hasn't picked a name yet isn't listed.
  const start = await fetch(`${ctx.base}/auth/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inviteCode: 'code' }),
  });
  const pl = start.headers.getSetCookie().find((c) => c.startsWith('pl=')).split(';')[0];
  const state = new URL((await start.json()).url).searchParams.get('state');
  await fetch(`${ctx.base}/auth/callback?code=code-14&state=${state}&scope=activity:read`, { headers: { Cookie: pl }, redirect: 'manual' });

  const a = await ann('GET', '/api/members');
  assert.equal(a.status, 200);
  assert.equal(a.data.inviteCode, 'code'); // the room code, to invite a friend
  assert.equal(a.data.sharing, true);
  assert.deepEqual(a.data.members.map((m) => [m.nickname, m.isYou, m.sharing, m.streak]),
    [['Ann', true, true, 3], ['Ben', false, true, 0], ['Cy', false, false, null]]);
  for (const m of a.data.members) {
    assert.deepEqual(Object.keys(m).sort(), ['isYou', 'joinedAt', 'key', 'nickname', 'sharesActivities', 'sharing', 'streak']);
    assert.match(m.key, /^[0-9a-f]{12}$/);
    assert.ok(!Number.isNaN(Date.parse(m.joinedAt)));
  }

  // Cy doesn't share, so sees names but no one else's streak.
  const c = await cy('GET', '/api/members');
  assert.equal(c.data.sharing, false);
  assert.deepEqual(c.data.members.map((m) => [m.nickname, m.streak]), [['Cy', 0], ['Ann', null], ['Ben', null]]);

  const anon = await fetch(`${ctx.base}/api/members`);
  assert.equal(anon.status, 401);
});

test('People: activities only between two people who both share them, stats only, never titles', async () => {
  const keyOf = async (call, name) => (await call('GET', '/api/members')).data.members.find((m) => m.nickname === name).key;
  const annKey = await keyOf(ann, 'Ann');
  const benKey = await keyOf(ann, 'Ben');
  const cyKey = await keyOf(ann, 'Cy');
  const clinicId = ++nextId;
  ctx.db.prepare(`INSERT INTO activities (id, athlete_id, name, sport_type, start_date, distance, moving_time, elevation, fetched_at)
                  VALUES (?, 12, 'Run to the clinic', 'Run', ?, 5000, 1800, 40, ?)`).run(clinicId, week.start + 3600_000, Date.now());
  const benCount = ctx.db.prepare('SELECT COUNT(*) AS n, SUM(distance) AS d FROM activities WHERE athlete_id = 12 AND start_date >= ?').get(week.start);
  const setMe = (call, name, shareOptIn, shareActivities) =>
    call('POST', '/api/me', { nickname: name, shareOptIn, ...(shareActivities === undefined ? {} : { shareActivities }) });

  // Off for everyone to start: nobody can open anyone's list.
  assert.equal((await ann('GET', '/api/me')).data.shareActivities, false);
  let r = await ann('GET', `/api/members/${benKey}/activities`);
  assert.equal(r.status, 403);
  assert.match(r.data.error, /Show my activities/);
  assert.equal((await ann('GET', '/api/members')).data.members.find((m) => m.nickname === 'Ben').sharesActivities, false);

  // Ben turns it on; Ann hasn't, so Ann still can't look (it's both ways or not at all).
  await setMe(ben, 'Ben', true, true);
  assert.equal((await ann('GET', '/api/members')).data.members.find((m) => m.nickname === 'Ben').sharesActivities, true);
  assert.equal((await ann('GET', `/api/members/${benKey}/activities`)).status, 403);

  // Ann turns it on too: now she sees Ben's runs, without titles.
  await setMe(ann, 'Ann', true, true);
  r = await ann('GET', `/api/members/${benKey}/activities`);
  assert.equal(r.status, 200);
  assert.equal(r.data.nickname, 'Ben');
  assert.equal(r.data.activities.length, benCount.n);
  const act = r.data.activities.find((a) => a.id === String(clinicId));
  assert.deepEqual(Object.keys(act).sort(), ['distance', 'elevation', 'id', 'movingTime', 'sportType', 'startDate', 'sweat', 'tooFast', 'url']);
  assert.ok(!JSON.stringify(r.data).includes('clinic'));
  assert.equal(act.sweat.toFixed(2), '10.40'); // 5 km in 30 min, 40 m up: 10 × 1.04
  assert.deepEqual([r.data.totals.distance, r.data.totals.activities], [benCount.d, benCount.n]);

  // Onboarding (no shareActivities in the body) leaves the setting alone.
  await setMe(ben, 'Ben', true);
  assert.equal((await ben('GET', '/api/me')).data.shareActivities, true);

  // Stopping sharing totals stops sharing activities too.
  await setMe(ben, 'Ben', false);
  assert.equal((await ann('GET', `/api/members/${benKey}/activities`)).status, 403);
  await setMe(ben, 'Ben', true);
  assert.equal((await ann('GET', `/api/members/${benKey}/activities`)).status, 200);

  // Cy (not sharing) can't open anything, and doesn't learn who shares activities.
  assert.equal((await cy('GET', `/api/members/${benKey}/activities`)).status, 403);
  assert.ok((await cy('GET', '/api/members')).data.members.every((m) => m.sharesActivities === false));
  // Ann can't open Cy's (Cy doesn't share); unknown keys are 404; you can always open your own.
  assert.equal((await ann('GET', `/api/members/${cyKey}/activities`)).status, 403);
  assert.equal((await ann('GET', '/api/members/000000000000/activities')).status, 404);
  assert.equal((await ann('GET', `/api/members/${annKey}/activities`)).data.isYou, true);
  assert.equal((await fetch(`${ctx.base}/api/members/${benKey}/activities`)).status, 401);

  await setMe(ann, 'Ann', true, false);
  await setMe(ben, 'Ben', true, false);
});

test('results are deleted 2 days after the week ends; disconnecting removes devices', async () => {
  await ctx.services().sync.purge(prev.start + 9 * 24 * 3600_000 + 1000);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM weekly_results').get().n, 0);
  assert.equal((await ann('GET', '/api/leaderboard')).data.recap, null);

  await ann('POST', '/api/disconnect', {});
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE athlete_id = 11').get().n, 0);
});

test('cleanSubscription only accepts real push services', () => {
  const keys = annPhone.subscription.keys;
  for (const ok of ['https://web.push.apple.com/abc', 'https://fcm.googleapis.com/fcm/send/x',
    'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://wns2-db5p.notify.windows.com/w/?token=x']) {
    assert.ok(cleanSubscription({ endpoint: ok, keys }), ok);
  }
  for (const bad of ['http://web.push.apple.com/abc', 'https://push.apple.com.evil.com/x', 'https://localhost/x', 'nope']) {
    assert.equal(cleanSubscription({ endpoint: bad, keys }), null, bad);
  }
});
