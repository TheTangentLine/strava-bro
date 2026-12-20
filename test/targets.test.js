// The group target (Sweat per week): propose, re-set, majority votes, decline, withdraw. Fresh Worker and database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, insertActivity } from './harness.js';
import { currentWeek } from '../src/time.js';

let ctx;
let base;

before(async () => {
  ctx = await startTestApp({
    BASE_URL: 'http://localhost:3000',
    STRAVA_CLIENT_ID: '1',
    STRAVA_CLIENT_SECRET: 's',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'v',
    INVITE_CODE: 'code', LEADERBOARD_TZ: 'UTC',
  });
  base = ctx.base;
});

after(() => ctx.close());

/** Signs in an athlete and returns a function that calls the API as them. */
async function member(id, nickname, shareOptIn = true) {
  const start = await fetch(`${base}/auth/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inviteCode: 'code' }),
  });
  const pl = start.headers.getSetCookie().find((c) => c.startsWith('pl=')).split(';')[0];
  const state = new URL((await start.json()).url).searchParams.get('state');
  const cb = await fetch(`${base}/auth/callback?code=code-${id}&state=${state}&scope=activity:read`, {
    headers: { Cookie: pl }, redirect: 'manual',
  });
  const sid = cb.headers.getSetCookie().find((c) => c.startsWith('sid=')).split(';')[0];
  const call = async (method, p, json) => {
    const res = await fetch(base + p, {
      method,
      headers: { Cookie: sid, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
  await call('POST', '/api/me', { nickname, shareOptIn });
  return call;
}

const KM = 1000;
let sam, alex, jo, priv;

test('setup: three sharing members and one who does not share', async () => {
  sam = await member(1, 'Sam');
  alex = await member(2, 'Alex');
  jo = await member(3, 'Jo');
  priv = await member(4, 'Priv', false);
  // A new room starts at 20 Sweat. The tests below start from no target at all.
  const r = await sam('GET', '/api/target');
  assert.equal(r.data.active.sweat, 20);
  assert.equal(r.data.pending, null);
  ctx.db.prepare('DELETE FROM targets').run();
  assert.deepEqual((await sam('GET', '/api/target')).data, { active: null, pending: null });
});

test('validation', async () => {
  for (const body of [
    {},
    { sweat: 0 },
    { sweat: 0.4 }, // rounds to 0
    { sweat: 501 },
    { sweat: '30' },
    { sweat: -5 },
    { sweat: Infinity },
    { run: 10_000, walk: 5_000 }, // the old shapes
    { metric: 'distance', value: 30_000 },
  ]) {
    const r = await sam('POST', '/api/target', body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test('someone who does not share cannot propose or vote, and sees no proposal', async () => {
  assert.equal((await priv('POST', '/api/target', { sweat: 30 })).status, 403);
});

test('propose: pending until more than half of the people sharing agree', async () => {
  const r = await sam('POST', '/api/target', { sweat: 30 });
  assert.equal(r.status, 200);
  assert.equal(r.data.active, null);
  const p = r.data.pending;
  assert.equal(p.sweat, 30);
  assert.equal(p.proposedBy, 'You');
  assert.equal(p.yourVote, 'agree');
  assert.deepEqual([p.agrees, p.declines, p.needed, p.members], [1, 0, 2, 3]);
  assert.deepEqual(p.votes.map((v) => [v.nickname, v.vote]), [['Alex', null], ['Jo', null], ['Sam', 'agree']]);

  const seenByAlex = await alex('GET', '/api/target');
  assert.equal(seenByAlex.data.pending.proposedBy, 'Sam');
  assert.equal(seenByAlex.data.pending.yourVote, null);
  assert.equal(seenByAlex.data.pending.canWithdraw, false);
  assert.equal((await priv('GET', '/api/target')).data.pending, null);

  // 2 of 3 is more than half: it goes live without Jo.
  const afterAlex = await alex('POST', '/api/target/vote', { id: p.id, vote: 'agree' });
  assert.equal(afterAlex.data.active.sweat, 30);
  assert.equal(afterAlex.data.pending, null);

  // Everyone, including people who don't share, sees the active target on the board.
  const board = await priv('GET', '/api/leaderboard');
  assert.equal(board.data.target.active.sweat, 30);
  assert.deepEqual(board.data.target.active.you, { sweat: 0, run: 0, walk: 0 });
});

test('re-set: the active target stays until the new one is agreed', async () => {
  const first = await alex('POST', '/api/target', { sweat: 40 });
  const second = await jo('POST', '/api/target', { sweat: 25 }); // replaces Alex's
  assert.notEqual(second.data.pending.id, first.data.pending.id);
  assert.equal(second.data.active.sweat, 30);

  // A vote on the replaced proposal is refused.
  assert.equal((await sam('POST', '/api/target/vote', { id: first.data.pending.id, vote: 'agree' })).status, 409);

  const done = await sam('POST', '/api/target/vote', { id: second.data.pending.id, vote: 'agree' });
  assert.equal(done.data.active.sweat, 25);
});

test('a decline is a vote, which you can change; a proposal fails once a majority is out of reach', async () => {
  const r = await sam('POST', '/api/target', { sweat: 35 });
  const id = r.data.pending.id;
  const d = await alex('POST', '/api/target/vote', { id, vote: 'decline' });
  assert.equal(d.data.declined, true);
  assert.deepEqual([d.data.pending.agrees, d.data.pending.declines, d.data.pending.yourVote], [1, 1, 'decline']);
  assert.deepEqual(d.data.pending.votes.map((v) => [v.nickname, v.vote]), [['Alex', 'decline'], ['Jo', null], ['Sam', 'agree']]);
  // Alex changes their mind: 2 of 3 agree.
  const a = await alex('POST', '/api/target/vote', { id, vote: 'agree' });
  assert.equal(a.data.active.sweat, 35);

  // Two of three decline: it can't reach a majority, so it's dropped. The target stays.
  const r2 = await sam('POST', '/api/target', { sweat: 45 });
  await alex('POST', '/api/target/vote', { id: r2.data.pending.id, vote: 'decline' });
  const out = await jo('POST', '/api/target/vote', { id: r2.data.pending.id, vote: 'decline' });
  assert.equal(out.data.pending, null);
  assert.equal(out.data.active.sweat, 35);
});

test('only the proposer can withdraw', async () => {
  const r = await sam('POST', '/api/target', { sweat: 50 });
  const id = r.data.pending.id;
  assert.equal((await alex('POST', '/api/target/withdraw', { id })).status, 403);
  const w = await sam('POST', '/api/target/withdraw', { id });
  assert.equal(w.status, 200);
  assert.equal(w.data.pending, null);
});

test('proposing the current target again is refused', async () => {
  const r = await sam('POST', '/api/target', { sweat: 35 });
  assert.equal(r.status, 409);
});

test('the majority follows who is sharing right now', async () => {
  const r = await sam('POST', '/api/target', { sweat: 28 });
  const id = r.data.pending.id;
  // Priv starts sharing: 4 people, so it needs 3.
  await priv('POST', '/api/me', { nickname: 'Priv', shareOptIn: true });
  const two = await alex('POST', '/api/target/vote', { id, vote: 'agree' });
  assert.deepEqual([two.data.pending.agrees, two.data.pending.needed], [2, 3]);

  // Priv stops sharing again: 2 of 3 is enough, so it goes live.
  await priv('POST', '/api/me', { nickname: 'Priv', shareOptIn: false });
  const now = await sam('GET', '/api/target');
  assert.equal(now.data.active.sweat, 28);
});

test('values are rounded to whole Sweat', async () => {
  const r = await sam('POST', '/api/target', { sweat: 32.6 });
  assert.equal(r.data.pending.sweat, 33);
  await sam('POST', '/api/target/withdraw', { id: r.data.pending.id });
});

test('progress: Sweat from runs and walks together, with run and walk km as raw stats', async () => {
  const week = currentWeek('UTC');
  let n = 9_000_000_000;
  const add = (athleteId, sportType, km, minutes, elevation = 0) => insertActivity(ctx.db, {
    id: ++n, athleteId, name: '', sportType, startDate: week.start + 3_600_000,
    distance: km * KM, movingTime: minutes * 60, elevation, fetchedAt: Date.now(),
  });
  add(1, 'Run', 10, 60);        // Sam: 10 km at 6:00/km = 20 Sweat
  add(1, 'Walk', 5, 60, 200);   // 5 km at pace 12, 200 m up = 5 × 1.2 = 6 Sweat
  add(2, 'TrailRun', 10, 60);   // Alex: 20 Sweat
  add(2, 'Hike', 3, 45);        // 3 km at 15:00/km = 2.4 Sweat
  ctx.db.prepare("UPDATE targets SET sweat_value = 26 WHERE status = 'active'").run();
  const b = (await sam('GET', '/api/leaderboard')).data;
  assert.deepEqual(b.target.active.you, { sweat: 26, run: 10 * KM, walk: 5 * KM });
  const names = (keys) => b.entries.filter((e) => keys.includes(e.key)).map((e) => e.nickname).sort();
  assert.deepEqual(names(b.target.active.reachedKeys), ['Sam']); // exactly 26 counts
  assert.equal(b.target.active.reached, 1);
  assert.equal(b.entries.find((e) => e.nickname === 'Alex').sweat.toFixed(1), '22.4');
  assert.equal(b.myActivities.find((a) => a.sportType === 'Walk').sweat, 6);

  // The Run filter shows Sweat from runs only; target progress still counts both.
  const runs = (await sam('GET', '/api/leaderboard?sport=run')).data;
  assert.equal(runs.me.sweat, 20);
  assert.equal(runs.target.active.you.sweat, 26);

  ctx.db.prepare("UPDATE targets SET sweat_value = 22 WHERE status = 'active'").run();
  const b2 = (await sam('GET', '/api/leaderboard')).data;
  assert.deepEqual(names(b2.target.active.reachedKeys), ['Alex', 'Sam']);
  ctx.db.prepare('DELETE FROM activities').run();
});

test('two people agreeing at the same moment: one active target, never two', async () => {
  const r = await sam('POST', '/api/target', { sweat: 60 });
  const id = r.data.pending.id;
  const [x, y] = await Promise.all([
    alex('POST', '/api/target/vote', { id, vote: 'agree' }),
    jo('POST', '/api/target/vote', { id, vote: 'agree' }),
  ]);
  assert.ok([x.status, y.status].every((st) => st === 200 || st === 409));
  assert.equal((await sam('GET', '/api/target')).data.active.sweat, 60);
  // The database never holds two pending or two active targets.
  const counts = ctx.db.prepare('SELECT status, COUNT(*) AS n FROM targets GROUP BY status').all();
  for (const { n } of counts) assert.equal(n, 1);
});

test('when the proposer disconnects, the proposal stays and anyone can withdraw it', async () => {
  const r = await jo('POST', '/api/target', { sweat: 45 });
  await jo('POST', '/api/disconnect', {});
  const seen = await sam('GET', '/api/target');
  assert.equal(seen.data.pending.proposedBy, 'Someone who left');
  assert.equal(seen.data.pending.canWithdraw, true);
  assert.equal((await alex('POST', '/api/target/withdraw', { id: r.data.pending.id })).status, 200);
});
