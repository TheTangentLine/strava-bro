// The week with friends in several time zones: your own Monday to Sunday, closed for everyone at
// once when Sunday is over for the person furthest behind.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './harness.js';
import { runScheduled, CRON } from '../src/jobs.js';

const T = (s) => Date.parse(s);
const HOUR = 3600;
const BRISBANE = 10 * HOUR;
const VIETNAM = 7 * HOUR;
const LONDON = 0;
const realNow = Date.now;
let clock = T('2026-12-16T02:00:00Z'); // a Wednesday
let ctx;
let nextId = 1;
const people = {};

before(async () => {
  Date.now = () => clock;
  ctx = await startTestApp({
    BASE_URL: 'http://localhost:3000', STRAVA_CLIENT_ID: '1', STRAVA_CLIENT_SECRET: 's',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'v', INVITE_CODE: 'first', LEADERBOARD_TZ: 'Australia/Brisbane',
  });
  for (const [id, name] of [[1, 'Bri'], [2, 'Viet']]) people[id] = await member(id, name);
});
after(async () => { await ctx.close(); Date.now = realNow; });

async function member(id, nickname) {
  const start = await fetch(`${ctx.base}/auth/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inviteCode: 'first' }),
  });
  const pl = start.headers.getSetCookie().find((c) => c.startsWith('pl=')).split(';')[0];
  const state = new URL((await start.json()).url).searchParams.get('state');
  const cb = await fetch(`${ctx.base}/auth/callback?code=code-${id}&state=${state}&scope=activity:read`, { headers: { Cookie: pl }, redirect: 'manual' });
  const sid = cb.headers.getSetCookie().find((c) => c.startsWith('sid=')).split(';')[0];
  const call = async (method, p, json) => (await fetch(ctx.base + p, {
    method, headers: { Cookie: sid, ...(json ? { 'Content-Type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined,
  })).json();
  await call('POST', '/api/me', { nickname, shareOptIn: true });
  return call;
}
/** A run at an instant, recorded somewhere `offset` seconds from UTC, arriving by webhook. */
async function run(athleteId, at, offset, km) {
  const id = nextId++;
  ctx.mock.addActivity({
    id, athleteId, start: T(at), start_date_local: new Date(T(at) + offset * 1000).toISOString(), distance: km * 1000, movingTime: km * 360, elevation: 0,
  });
  await fetch(`${ctx.base}/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ object_type: 'activity', aspect_type: 'create', object_id: id, owner_id: athleteId, updates: {} }),
  });
  await ctx.host.idle();
}
const cron = async (at) => { clock = T(at); await runScheduled(CRON, ctx.env, clock); };
const board = (id = 1) => people[id]('GET', '/api/leaderboard');
const km = (b) => Object.fromEntries(b.entries.map((e) => [e.nickname, e.distance / 1000]));
const results = () => ctx.db.prepare('SELECT week_start, athlete_id, distance, won FROM weekly_results JOIN season_weeks USING (week_start, room_id, athlete_id) ORDER BY week_start, athlete_id').all()
  .map((r) => [new Date(r.week_start).toISOString().slice(0, 10), r.athlete_id, r.distance / 1000, r.won]);

test('until anyone has run, the week follows LEADERBOARD_TZ', async () => {
  ctx.db.prepare('UPDATE room_members SET joined_at = ?').run(T('2026-12-01T00:00:00Z'));
  await cron('2026-12-16T02:00:00Z');
  const { week } = await board();
  assert.deepEqual([week.start, week.end, week.closesAt], ['2026-12-14T00:00:00.000Z', '2026-12-21T00:00:00.000Z', '2026-12-20T14:00:00.000Z']);
});

test('the week closes after the last Sunday, and each run counts on its own clock', async () => {
  await run(1, '2026-12-13T14:30:00Z', BRISBANE, 5); // Monday 00:30 in Brisbane: this week
  await run(2, '2026-12-13T14:30:00Z', VIETNAM, 50); // the same moment is Sunday 21:30 in Vietnam: last week
  await run(2, '2026-12-16T11:00:00Z', VIETNAM, 4);
  let b = await board();
  assert.deepEqual(km(b), { Bri: 5, Viet: 4 });
  assert.equal(b.week.closesAt, '2026-12-20T17:00:00.000Z'); // midnight in Vietnam, 3 am in Brisbane

  // Monday 01:00 in Brisbane. The old week is still open, for Viet's last hours.
  await cron('2026-12-20T15:00:00Z');
  await run(1, '2026-12-20T15:00:00Z', BRISBANE, 9); // Bri's Monday: next week
  await run(2, '2026-12-20T15:10:00Z', VIETNAM, 3); // Viet's Sunday: this week
  b = await board();
  assert.deepEqual(km(b), { Bri: 5, Viet: 7 });
  assert.equal(b.nextWeekActivities, 1);
  assert.deepEqual(b.myActivities.map((a) => a.startDate), ['2026-12-14T00:30:00.000Z']); // as Bri's clock said
  assert.deepEqual(results(), []);
  await people[1]('POST', '/api/sync'); // a full sync keeps the early one too
  assert.equal((await board()).nextWeekActivities, 1);

  await cron('2026-12-20T16:59:00Z');
  assert.deepEqual(results(), []);
  await cron('2026-12-20T17:00:00Z');
  assert.deepEqual(results(), [['2026-12-14', 1, 5, 0], ['2026-12-14', 2, 7, 1]]);
  b = await board();
  assert.deepEqual(km(b), { Bri: 9, Viet: 0 }); // the early run opens the new week
  assert.equal(b.nextWeekActivities, 0);
  assert.equal(b.recap.week.start, '2026-12-14T00:00:00.000Z');
  assert.deepEqual(b.recap.winners.map((w) => w.nickname), ['Viet']);
});

test('someone further behind moves the close, but never reopens a closed week', async () => {
  // It's still Sunday 18:00 in London, for the week that just closed.
  await run(2, '2026-12-20T18:00:00Z', LONDON, 6);
  clock = T('2026-12-20T18:05:00Z');
  let b = await board();
  assert.equal(b.week.start, '2026-12-21T00:00:00.000Z');
  assert.deepEqual(km(b), { Bri: 9, Viet: 0 }); // too late for the old week, and not in this one
  await run(2, '2026-12-22T08:00:00Z', LONDON, 6);
  await cron('2026-12-22T09:00:00Z');
  b = await board();
  assert.deepEqual(km(b), { Bri: 9, Viet: 6 });
  assert.equal(b.week.closesAt, '2026-12-28T00:00:00.000Z'); // 10 am in Brisbane
  assert.equal(results().length, 2); // closed once
  await cron('2026-12-27T17:00:00Z'); // midnight in Vietnam doesn't matter any more
  assert.equal((await board()).week.start, '2026-12-21T00:00:00.000Z');

  // Back home before the week ends: the close moves back too.
  await run(2, '2026-12-27T17:10:00Z', BRISBANE, 1); // Monday 03:10 in Brisbane
  await cron('2026-12-27T17:15:00Z');
  assert.deepEqual(results().slice(-2), [['2026-12-21', 1, 9, 1], ['2026-12-21', 2, 6, 0]]);
  assert.deepEqual(km(await board()), { Bri: 0, Viet: 1 });
});

test('a friend sees the day of a shared run, not the moment or the time zone', async () => {
  for (const [id, nickname] of [[1, 'Bri'], [2, 'Viet']]) await people[id]('POST', '/api/me', { nickname, shareOptIn: true, shareActivities: true });
  const key = (await board()).entries.find((e) => e.nickname === 'Viet').key;
  const { activities } = await people[1]('GET', `/api/members/${key}/activities`);
  assert.deepEqual(activities.map((a) => a.startDate), ['2026-12-28T03:10:00.000Z']);
  assert.ok(!JSON.stringify(activities).match(/offset|zone/i));
});
