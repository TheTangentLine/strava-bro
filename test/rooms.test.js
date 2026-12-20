// Several rooms in one app: each with its own code, board, target and winners. One Strava
// account can be in several rooms, with its own name and sharing choices in each.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, insertActivity } from './harness.js';
import { currentWeek } from '../src/time.js';
import { createRoom, newRoomCode, ROOM_CODE_PATTERN } from '../src/rooms.js';

let ctx;
let base;

before(async () => {
  ctx = await startTestApp({
    BASE_URL: 'http://localhost:3000',
    STRAVA_CLIENT_ID: '1',
    STRAVA_CLIENT_SECRET: 's',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'v',
    INVITE_CODE: 'first', // room 1
    LEADERBOARD_TZ: 'UTC',
  });
  base = ctx.base;
});

after(() => ctx.close());

/** Signs in (with a room code, or none) and returns a function that calls the API as them. */
async function signIn(id, code) {
  const start = await fetch(`${base}/auth/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(code ? { inviteCode: code } : {}),
  });
  if (start.status !== 200) return { status: start.status, data: await start.json() };
  const pl = start.headers.getSetCookie().find((c) => c.startsWith('pl=')).split(';')[0];
  const state = new URL((await start.json()).url).searchParams.get('state');
  const cb = await fetch(`${base}/auth/callback?code=code-${id}&state=${state}&scope=activity:read`, {
    headers: { Cookie: pl }, redirect: 'manual',
  });
  const sid = cb.headers.getSetCookie().find((c) => c.startsWith('sid='))?.split(';')[0];
  if (!sid) return { status: cb.status };
  return async (method, p, json) => {
    const res = await fetch(base + p, {
      method,
      headers: { Cookie: sid, ...(json ? { 'Content-Type': 'application/json' } : {}) },
      body: json ? JSON.stringify(json) : undefined,
    });
    return { status: res.status, data: await res.json() };
  };
}

const KM = 1000;
const week = currentWeek('UTC');
let nextId = 5_000_000_000;
const addRun = (athleteId, km) => insertActivity(ctx.db, {
  id: ++nextId, athleteId, name: 'Run', sportType: 'Run', startDate: week.start + 3_600_000,
  distance: km * KM, movingTime: km * 360, fetchedAt: Date.now(),
});
const names = (board) => board.entries.map((e) => e.nickname).sort();

let ann, bob, cat, club;

test('room codes', () => {
  for (let i = 0; i < 50; i++) assert.match(newRoomCode(), /^[a-hj-km-np-z2-9]{6}$/);
  assert.match('run-club-7', ROOM_CODE_PATTERN);
  assert.doesNotMatch('a', ROOM_CODE_PATTERN);
});

test('setup: INVITE_CODE is room 1; a second room starts with a 20 Sweat target', async () => {
  ann = await signIn(1, 'first');
  await ann('POST', '/api/me', { nickname: 'Ann', shareOptIn: true });
  bob = await signIn(2, 'FIRST'); // any case
  await bob('POST', '/api/me', { nickname: 'Bob', shareOptIn: true });

  club = await createRoom(ctx.services().db, { name: 'Run club', code: 'runclub' });
  assert.equal(club, 2);
  cat = await signIn(3, 'runclub');
  const me = await cat('GET', '/api/me');
  assert.deepEqual([me.data.room.name, me.data.onboarded, me.data.rooms.length], ['Run club', false, 1]);
  await cat('POST', '/api/me', { nickname: 'Cat', shareOptIn: true });

  assert.equal((await cat('GET', '/api/target')).data.active.sweat, 20);
  assert.equal((await ann('GET', '/api/target')).data.active.sweat, 20); // room 1's, from migration 0008
});

test('a wrong code is refused, and a new person needs one', async () => {
  const wrong = await signIn(9, 'nope');
  assert.equal(wrong.status, 403);
  assert.equal(wrong.data.error, "That room code isn't right.");
  assert.equal((await signIn(9)).status, 403); // the callback refuses a first sign-in without a code
});

test('boards are separate', async () => {
  addRun(1, 10); addRun(2, 5); addRun(3, 8);
  assert.deepEqual(names((await ann('GET', '/api/leaderboard')).data), ['Ann', 'Bob']);
  assert.deepEqual(names((await cat('GET', '/api/leaderboard')).data), ['Cat']);
  assert.deepEqual((await cat('GET', '/api/members')).data.members.map((m) => m.nickname), ['Cat']);
  assert.equal((await cat('GET', '/api/members')).data.inviteCode, 'runclub');
  assert.equal((await ann('GET', '/api/members')).data.inviteCode, 'first');
});

test('joining a second room: its own name and sharing, and the board switches to it', async () => {
  const j = await ann('POST', '/api/rooms/join', { code: 'RunClub' });
  assert.equal(j.status, 200);
  assert.deepEqual([j.data.room.name, j.data.onboarded, j.data.nickname], ['Run club', false, 'Ann']);
  assert.deepEqual(j.data.rooms.map((r) => [r.name, r.current]), [['Our room', false], ['Run club', true]]);

  // Not sharing in Run club yet: Cat doesn't see her, and she sees only her own totals there.
  assert.deepEqual(names((await cat('GET', '/api/leaderboard')).data), ['Cat']);
  assert.deepEqual((await ann('GET', '/api/leaderboard')).data.entries, []);

  await ann('POST', '/api/me', { nickname: 'Annie', shareOptIn: true });
  const club = (await ann('GET', '/api/leaderboard')).data;
  assert.deepEqual(names(club), ['Annie', 'Cat']);
  assert.equal(club.room.name, 'Run club');

  // Back to room 1: still "Ann" there, and Bob, not Cat.
  const sel = await ann('POST', '/api/rooms/select', { id: 1 });
  assert.equal(sel.data.room.name, 'Our room');
  assert.equal(sel.data.nickname, 'Ann');
  assert.deepEqual(names((await ann('GET', '/api/leaderboard')).data), ['Ann', 'Bob']);
  // Someone else's room can't be picked.
  assert.equal((await bob('POST', '/api/rooms/select', { id: club.room.id })).status, 404);
  assert.equal((await bob('POST', '/api/rooms/join', { code: 'zzzzzz' })).status, 403);
});

test('signing in on another device with a code joins that room; without one, opens the latest', async () => {
  const bobPhone = await signIn(2, 'runclub');
  assert.equal((await bobPhone('GET', '/api/me')).data.room.name, 'Run club');
  assert.equal((await bob('GET', '/api/me')).data.room.name, 'Our room'); // each device keeps its own room
  const bobTablet = await signIn(2);
  assert.equal((await bobTablet('GET', '/api/me')).data.room.name, 'Run club');
  // Joining again changes nothing.
  await signIn(2, 'runclub');
  assert.equal((await bob('GET', '/api/me')).data.rooms.length, 2);
});

test('targets are per room, with votes counted in that room', async () => {
  await ann('POST', '/api/rooms/select', { id: 2 });
  const p = await ann('POST', '/api/target', { sweat: 40 });
  // Run club: Annie and Cat share (Bob hasn't onboarded there), so it needs 2.
  assert.deepEqual([p.data.pending.needed, p.data.pending.members], [2, 2]);
  assert.equal((await bob('GET', '/api/target')).data.pending, null); // room 1 sees nothing
  // A vote from room 1 on Run club's proposal is refused.
  assert.equal((await bob('POST', '/api/target/vote', { id: p.data.pending.id, vote: 'agree' })).status, 409);
  const done = await cat('POST', '/api/target/vote', { id: p.data.pending.id, vote: 'agree' });
  assert.equal(done.data.active.sweat, 40);
  assert.equal((await bob('GET', '/api/target')).data.active.sweat, 20);
});

test("people and activities from another room can't be opened", async () => {
  const catKey = (await cat('GET', '/api/members')).data.members.find((m) => m.nickname === 'Cat').key;
  await cat('POST', '/api/me', { nickname: 'Cat', shareOptIn: true, shareActivities: true });
  await bob('POST', '/api/me', { nickname: 'Bob', shareOptIn: true, shareActivities: true });
  assert.equal((await bob('GET', `/api/members/${catKey}/activities`)).status, 404);
});

test('the week closes per room: winners, results and streaks', async () => {
  const prev = currentWeek('UTC', week.start - 1);
  ctx.db.prepare("INSERT OR REPLACE INTO app_state (key, value) VALUES ('recap_week', ?)").run(String(prev.start));
  ctx.db.prepare('UPDATE room_members SET joined_at = ?').run(prev.start - 1000);
  ctx.db.prepare('DELETE FROM activities').run();
  const add = (athleteId, km, minutes) => insertActivity(ctx.db, {
    id: ++nextId, athleteId, name: '', sportType: 'Run', startDate: prev.start + 3_600_000,
    distance: km * KM, movingTime: minutes * 60, fetchedAt: Date.now(),
  });
  add(1, 12, 72); // Ann: 12 km at pace 6 = 24 Sweat
  add(2, 13, 156);  // Bob: 13 km at pace 12 = 13 Sweat: further than Ann, but she wins on Sweat
  add(3, 20, 120); // Cat: 40 Sweat, 20 km
  await ctx.services().weekly.closeWeekIfNeeded(week.start + 3_600_000);

  const won = ctx.db.prepare('SELECT room_id, athlete_id, won, hit FROM season_weeks ORDER BY room_id, athlete_id').all()
    .map((r) => [r.room_id, r.athlete_id, r.won, r.hit]);
  // Room 1 (target 20): Ann wins and hits, Bob misses. Run club (target 40): Cat wins and hits,
  // Annie (same 12 km) misses. Bob isn't sharing in Run club, so he has no row there.
  assert.deepEqual(won, [[1, 1, 1, 1], [1, 2, 0, 0], [2, 1, 0, 0], [2, 3, 1, 1]]);
  const streak = (room, id) => ctx.db.prepare('SELECT target_streak AS s FROM room_members WHERE room_id = ? AND athlete_id = ?').get(room, id).s;
  assert.deepEqual([streak(1, 1), streak(2, 1), streak(2, 3)], [1, 0, 1]);

  // Each room's "Last week" card and winners are its own.
  await ann('POST', '/api/rooms/select', { id: 1 });
  const a1 = (await ann('GET', '/api/leaderboard')).data.recap;
  assert.deepEqual([a1.winners.map((w) => w.nickname), a1.target, a1.reached], [['Ann'], { sweat: 20 }, 1]);
  const c2 = (await cat('GET', '/api/leaderboard')).data.recap;
  assert.deepEqual([c2.winners.map((w) => w.nickname), c2.target, c2.you.rank], [['Cat'], { sweat: 40 }, 1]);
  assert.deepEqual((await cat('GET', '/api/history')).data.tally.map((t) => [t.nickname, t.wins]), [['Cat', 1], ['Annie', 0]]);
});

test('leaving a room removes you from it, but not your last room', async () => {
  const left = await ann('POST', '/api/rooms/leave', { id: 2 });
  assert.equal(left.status, 200);
  assert.deepEqual(left.data.rooms.map((r) => r.name), ['Our room']);
  assert.deepEqual(names((await cat('GET', '/api/leaderboard')).data), ['Cat']);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM season_weeks WHERE room_id = 2 AND athlete_id = 1').get().n, 0);
  // Her proposal stays as "Someone who left": it was already agreed, so nothing pending.
  const last = await ann('POST', '/api/rooms/leave', { id: 1 });
  assert.equal(last.status, 409);
  assert.match(last.data.error, /only room/);
  assert.equal((await ann('POST', '/api/rooms/leave', { id: 2 })).status, 404);
});

test('overtake alerts only go to people you share a room with', async () => {
  const { createOvertakes } = await import('../src/overtake.js');
  const sent = [];
  const push = { enabled: true, notify: async (ids, msg) => { sent.push(...ids.map((id) => [id, msg(id)])); return ids; } };
  const overtakes = createOvertakes({ db: ctx.services().db, push, log: { info() {} } });
  ctx.db.prepare('UPDATE room_members SET share_opt_in = 1, nickname = ? WHERE room_id = 2 AND athlete_id = 2').run('Bobby');
  addRun(1, 5); // Ann, room 1 only
  addRun(2, 6); // Bob, rooms 1 and 2

  // Cat (Run club only) goes past both: only Bob, her room-mate there, hears about it.
  const before = await overtakes.sweatBefore(3, week);
  addRun(3, 7);
  assert.deepEqual(await overtakes.check(3, before, week), [2]);
  assert.equal(sent[0][1].title, 'Cat passed you');
  assert.match(sent[0][1].body, /Cat: 14\.0 Sweat · You: 12\.0 Sweat this week\. Your move\./);

  // Ann gets ahead again; then Bob (in both rooms) passes Ann and Cat: each hears once, with
  // the room's name and the name he uses there.
  addRun(1, 2); // Ann 7 km
  const bobBefore = await overtakes.sweatBefore(2, week);
  addRun(2, 2);
  assert.deepEqual((await overtakes.check(2, bobBefore, week)).sort(), [1, 3]);
  const byId = Object.fromEntries(sent.slice(1));
  assert.equal(byId[1].title, 'Bob passed you');
  assert.match(byId[1].body, / in Our room\./);
  assert.equal(byId[3].title, 'Bobby passed you');
  assert.match(byId[3].body, / in Run club\./);
});

test('anyone in a room can rename it; People says who did', async () => {
  const r = await ann('POST', '/api/rooms/rename', { name: '  No   sweat no life ' });
  assert.equal(r.status, 200);
  assert.equal(r.data.room.name, 'No sweat no life');
  const people = (await bob('GET', '/api/members')).data;
  assert.equal(people.room.name, 'No sweat no life');
  assert.deepEqual([people.renamedBy.nickname, people.renamedBy.isYou], ['Ann', false]);
  assert.equal((await ann('GET', '/api/members')).data.renamedBy.isYou, true);
  assert.equal((await bob('GET', '/api/leaderboard')).data.room.name, 'No sweat no life');
  assert.equal((await cat('GET', '/api/members')).data.room.name, 'Run club'); // other rooms unchanged

  assert.equal((await ann('POST', '/api/rooms/rename', { name: '   ' })).status, 400);
  assert.equal((await ann('POST', '/api/rooms/rename', { name: 'x'.repeat(60) })).data.room.name.length, 40);
  // Bob hasn't picked his name in Run club yet, so he can't rename it.
  const bobThere = await signIn(2, 'runclub');
  assert.equal((await bobThere('POST', '/api/rooms/rename', { name: 'Bob club' })).status, 403);
});
