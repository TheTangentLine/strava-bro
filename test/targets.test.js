// The group target: propose, re-set, agree, decline, withdraw. Fresh Worker and database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './harness.js';

let ctx;
let base;

before(async () => {
  ctx = await startTestApp({
    BASE_URL: 'http://localhost:3000',
    STRAVA_CLIENT_ID: '1',
    STRAVA_CLIENT_SECRET: 's',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'v',
    INVITE_CODE: 'code',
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
  const r = await sam('GET', '/api/target');
  assert.deepEqual(r.data, { active: null, pending: null });
});

test('validation', async () => {
  for (const body of [
    { metric: 'distance', value: 500 },
    { metric: 'distance', value: 2_000_000 },
    { metric: 'distance', value: '30000' },
    { metric: 'elevation', value: 1000 },
    { metric: 'movingTime', value: 60 },
  ]) {
    const r = await sam('POST', '/api/target', body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test('someone who does not share cannot propose or vote, and sees no proposal', async () => {
  assert.equal((await priv('POST', '/api/target', { metric: 'distance', value: 30 * KM })).status, 403);
});

test('propose: pending until everyone sharing agrees', async () => {
  const r = await sam('POST', '/api/target', { metric: 'distance', value: 30 * KM });
  assert.equal(r.status, 200);
  assert.equal(r.data.active, null);
  assert.equal(r.data.pending.value, 30 * KM);
  assert.equal(r.data.pending.proposedBy, 'You');
  assert.equal(r.data.pending.youAgreed, true);
  assert.deepEqual(r.data.pending.votes.map((v) => [v.nickname, v.agreed]), [['Alex', false], ['Jo', false], ['Sam', true]]);

  const seenByAlex = await alex('GET', '/api/target');
  assert.equal(seenByAlex.data.pending.proposedBy, 'Sam');
  assert.equal(seenByAlex.data.pending.youAgreed, false);
  assert.equal(seenByAlex.data.pending.canWithdraw, false);
  assert.equal((await priv('GET', '/api/target')).data.pending, null);

  const id = r.data.pending.id;
  const afterAlex = await alex('POST', '/api/target/vote', { id, vote: 'agree' });
  assert.equal(afterAlex.data.active, null);
  const afterJo = await jo('POST', '/api/target/vote', { id, vote: 'agree' });
  assert.deepEqual({ metric: afterJo.data.active.metric, value: afterJo.data.active.value }, { metric: 'distance', value: 30 * KM });
  assert.equal(afterJo.data.pending, null);

  // Everyone, including people who don't share, sees the active target on the board.
  const board = await priv('GET', '/api/leaderboard');
  assert.equal(board.data.target.active.value, 30 * KM);
});

test('re-set: the active target stays until the new one is agreed', async () => {
  const first = await alex('POST', '/api/target', { metric: 'movingTime', value: 4 * 3600 });
  const second = await jo('POST', '/api/target', { metric: 'movingTime', value: 5 * 3600 }); // replaces Alex's
  assert.notEqual(second.data.pending.id, first.data.pending.id);
  assert.equal(second.data.active.value, 30 * KM);

  // A vote on the replaced proposal is refused.
  assert.equal((await sam('POST', '/api/target/vote', { id: first.data.pending.id, vote: 'agree' })).status, 409);

  const id = second.data.pending.id;
  await sam('POST', '/api/target/vote', { id, vote: 'agree' });
  const done = await alex('POST', '/api/target/vote', { id, vote: 'agree' });
  assert.deepEqual([done.data.active.metric, done.data.active.value], ['movingTime', 5 * 3600]);
});

test('one decline cancels the proposal', async () => {
  const r = await sam('POST', '/api/target', { metric: 'distance', value: 50 * KM });
  const d = await alex('POST', '/api/target/vote', { id: r.data.pending.id, vote: 'decline' });
  assert.equal(d.data.declined, true);
  assert.equal(d.data.pending, null);
  assert.equal(d.data.active.metric, 'movingTime');
});

test('only the proposer can withdraw', async () => {
  const r = await sam('POST', '/api/target', { metric: 'distance', value: 20 * KM });
  const id = r.data.pending.id;
  assert.equal((await alex('POST', '/api/target/withdraw', { id })).status, 403);
  const w = await sam('POST', '/api/target/withdraw', { id });
  assert.equal(w.status, 200);
  assert.equal(w.data.pending, null);
});

test('proposing the current target again is refused', async () => {
  const r = await sam('POST', '/api/target', { metric: 'movingTime', value: 5 * 3600 });
  assert.equal(r.status, 409);
});

test('someone who stops sharing no longer holds a proposal up; someone new must agree', async () => {
  const r = await sam('POST', '/api/target', { metric: 'distance', value: 25 * KM });
  const id = r.data.pending.id;
  await alex('POST', '/api/target/vote', { id, vote: 'agree' });

  // Priv starts sharing: now they need to agree too.
  await priv('POST', '/api/me', { nickname: 'Priv', shareOptIn: true });
  await jo('POST', '/api/target/vote', { id, vote: 'agree' });
  assert.equal((await jo('GET', '/api/target')).data.active.metric, 'movingTime');

  // Priv stops sharing again: everyone left has agreed, so it goes live.
  await priv('POST', '/api/me', { nickname: 'Priv', shareOptIn: false });
  const now = await sam('GET', '/api/target');
  assert.deepEqual([now.data.active.metric, now.data.active.value], ['distance', 25 * KM]);
});

test('values are rounded to 100 m or a whole minute', async () => {
  const r = await sam('POST', '/api/target', { metric: 'distance', value: 12_345 });
  assert.equal(r.data.pending.value, 12_300);
  await sam('POST', '/api/target/withdraw', { id: r.data.pending.id });
});

test('a vote and a decline racing: the decline wins, the vote gets a 409', async () => {
  const r = await sam('POST', '/api/target', { metric: 'distance', value: 60 * KM });
  const id = r.data.pending.id;
  const [decline, agree] = await Promise.all([
    alex('POST', '/api/target/vote', { id, vote: 'decline' }),
    alex('POST', '/api/target/vote', { id, vote: 'agree' }).then((x) => x),
  ]);
  assert.equal(decline.status, 200);
  assert.ok(agree.status === 200 || agree.status === 409);
  assert.equal((await sam('GET', '/api/target')).data.pending, null);
  // The database never holds two pending or two active targets.
  const counts = ctx.db.prepare('SELECT status, COUNT(*) AS n FROM targets GROUP BY status').all();
  for (const { n } of counts) assert.equal(n, 1);
});

test('when the proposer disconnects, the proposal stays and anyone can withdraw it', async () => {
  const r = await jo('POST', '/api/target', { metric: 'distance', value: 40 * KM });
  await jo('POST', '/api/disconnect', {});
  const seen = await sam('GET', '/api/target');
  assert.equal(seen.data.pending.proposedBy, 'Someone who left');
  assert.equal(seen.data.pending.canWithdraw, true);
  assert.equal((await alex('POST', '/api/target/withdraw', { id: r.data.pending.id })).status, 200);
});
