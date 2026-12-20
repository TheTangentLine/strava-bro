// Awards: the rules, and earning, seeing and sharing them end to end.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AWARDS, TIERS } from '../public/award-list.js';
import { startTestApp, insertActivity } from './harness.js';
import { currentWeek, weekendStart } from '../src/time.js';
import { createRoom } from '../src/rooms.js';
import { awardsFromActivities, awardsFromWeek, awardsFromWin, goodCountries } from '../src/awards.js';

const TZ = 'Australia/Brisbane'; // UTC+10, no daylight saving
const at = (hour, minute = 0) => Date.UTC(2026, 11, 15, hour - 10, minute);
const act = (sport_type, km, minutes, o = {}) =>
  ({ sport_type, distance: km * 1000, moving_time: minutes * 60, elevation: 0, start_date: at(18), ...o });
const from = (list, o = {}) => awardsFromActivities(list, { timeZone: TZ, ...o });

test('rules: activities', () => {
  assert.deepEqual(from([act('Walk', 10, 120)]), ['snail']);
  assert.deepEqual(from([act('Walk', 6, 90), act('Walk', 6, 90)]), []); // not in one go
  assert.deepEqual(from([act('Run', 10, 70)]), []);
  assert.deepEqual(from([act('Run', 2, 14, { start_date: at(5, 29) })]), ['rooster']);
  assert.deepEqual(from([act('Run', 2, 14, { start_date: at(5, 30) })]), []);
  assert.deepEqual(from([act('Walk', 2, 24, { start_date: at(5) })]), []);
  // On the runner's own clock, whatever the board's: 8:15 in Brisbane is 5:15 in Vietnam.
  const vietnam = { timeZone: 'Asia/Ho_Chi_Minh' };
  assert.deepEqual(from([act('Run', 2, 14, { start_date: at(8, 15), utc_offset: 36_000 })], vietnam), []);
  assert.deepEqual(from([act('Run', 2, 14, { start_date: at(5, 15), utc_offset: 36_000 })], vietnam), ['rooster']);
  assert.deepEqual(from([act('Run', 2, 14, { start_date: at(8, 15), utc_offset: 25_200 })], vietnam), ['rooster']);
  assert.deepEqual(from([act('Run', 5, 25)]), ['pace-five']);
  assert.deepEqual(from([act('Run', 5, 25.1)]), []);
  assert.deepEqual(from([act('Run', 4.9, 20)]), []);
  assert.deepEqual(from([act('Run', 20, 30)]), []); // 40 km/h: somebody drove
  assert.deepEqual(from([act('Walk', 3, 60, { elevation: 300 }), act('Run', 3, 30, { elevation: 200 })]), ['mountain']);
  assert.ok(from([act('Run', 42.195, 300)]).includes('goat'));
  assert.ok(from([act('Run', 42.195, 300)]).includes('half')); // a full one covers it
  const halves = from([act('Run', 21.1, 130), act('Run', 21.1, 130)]);
  assert.ok(halves.includes('half') && !halves.includes('goat'));
  assert.ok(!from([act('Run', 21, 130)]).includes('half'));
  assert.ok(!from([act('Walk', 22, 300)]).includes('half'));
});

test('rules: 20 Sweat, streaks and comebacks', () => {
  const good = [act('Run', 10, 60)]; // exactly 20 Sweat
  assert.deepEqual(from(good), ['first-sweat']);
  assert.deepEqual(from(good, { streak: 3 }), ['first-sweat']);
  assert.deepEqual(from(good, { streak: 4 }), ['first-sweat', 'pool-party']);
  assert.deepEqual(from(good, { misses: 2 }), ['first-sweat', 'ghost']);
  assert.deepEqual(awardsFromWeek(19.99, {}), []);
  assert.deepEqual(awardsFromWeek(20.95, { bare: 3 }), ['first-sweat']);
  assert.deepEqual(awardsFromWeek(20.95, { bare: 4 }), ['first-sweat', 'potato']);
  assert.deepEqual(awardsFromWeek(21, { bare: 4 }), ['first-sweat']); // did too much
  assert.deepEqual(awardsFromWeek(30, { weekend: 21 }), ['first-sweat', 'whisker']);
  assert.deepEqual(awardsFromWeek(30, { weekend: 20.9 }), ['first-sweat']);
  assert.deepEqual(awardsFromWeek(15, { weekend: 15 }), []); // still needs 20
  // Well Done: 150% of a room's target, and only targets of 20 or more count.
  assert.deepEqual(awardsFromWeek(30, { target: 20 }), ['first-sweat', 'well-done']);
  assert.deepEqual(awardsFromWeek(29.9, { target: 20 }), ['first-sweat']);
  assert.deepEqual(awardsFromWeek(30, { target: 25 }), ['first-sweat']);
  assert.deepEqual(awardsFromWeek(30, { target: 5 }), ['first-sweat']);
  assert.deepEqual(awardsFromWeek(30, {}), ['first-sweat']);
  assert.deepEqual(from([act('Run', 15, 90)], { target: 20 }), ['first-sweat', 'well-done']);
  assert.deepEqual(awardsFromWeek(21, { misses: 1 }), ['first-sweat']);
});

test('rules: a country counts once it has 20 Sweat of its own in the week', () => {
  const run = (country, km = 10, minutes = 60) => act('Run', km, minutes, { country });
  assert.deepEqual(goodCountries([run('VN'), run('AU', 5, 30), run(null)]), ['VN']);
  assert.deepEqual(goodCountries([run('VN', 5, 30), run('VN', 5, 30), run('JP', 10, 50)]), ['VN', 'JP']);
  assert.deepEqual(goodCountries([run('VN', 40, 60)]), []); // a bus tour
});

test('the weekend starts on Saturday 00:00 local, also when the clocks change', () => {
  const w = currentWeek(TZ, at(12));
  assert.equal(weekendStart(TZ, w), Date.UTC(2026, 11, 18, 14)); // Sat 19 Dec in Brisbane
  const sydney = currentWeek('Australia/Sydney', Date.UTC(2026, 9, 1)); // clocks go forward Sun 4 Oct
  assert.equal(weekendStart('Australia/Sydney', sydney), Date.UTC(2026, 9, 2, 14));
});

test('rules: winning needs 5 people sharing', () => {
  const team = (...sweat) => sweat.map((k, i) => ({ id: i + 1, sweat: k }));
  const past = (id, size = 5) => ({ size, winners: new Set([id]) });
  assert.deepEqual(awardsFromWin(team(9, 1, 1, 1)), []);
  assert.deepEqual(awardsFromWin(team(9, 1, 0, 0, 0)), [[1, 'mvp']]);
  assert.deepEqual(awardsFromWin(team(0, 0, 0, 0, 0)), []);
  assert.deepEqual(awardsFromWin(team(8.5, 9, 1, 1, 1)), [[2, 'mvp']]);
  assert.deepEqual(awardsFromWin(team(9, 9, 1, 1, 1)), [[1, 'mvp'], [2, 'mvp']]); // a tie
  assert.deepEqual(awardsFromWin(team(9, 1, 1, 1, 1), [past(1), past(1)]), [[1, 'mvp'], [1, 'three-peat']]);
  assert.deepEqual(awardsFromWin(team(9, 1, 1, 1, 1), [past(1), past(2)]), [[1, 'mvp']]);
  assert.deepEqual(awardsFromWin(team(9, 1, 1, 1, 1), [past(1), past(1, 4)]), [[1, 'mvp']]);
});

test('every award has a level and its two pictures (npm run awards)', () => {
  const tiers = TIERS.map(([id]) => id);
  for (const a of AWARDS) {
    assert.ok(tiers.includes(a.tier), a.id);
    for (const name of [a.id, `locked-${a.id}`]) {
      assert.ok(fs.statSync(new URL(`../public/awards/${name}.webp`, import.meta.url)).size > 2000, name);
    }
  }
});

// ---------- end to end ----------

let ctx;
const week = currentWeek('UTC');
const people = {};

before(async () => {
  ctx = await startTestApp({
    BASE_URL: 'http://localhost:3000', STRAVA_CLIENT_ID: '1', STRAVA_CLIENT_SECRET: 's',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'v', INVITE_CODE: 'first', LEADERBOARD_TZ: 'UTC',
  });
  for (const [id, name] of [[1, 'Ann'], [2, 'Bob'], [3, 'Cat'], [4, 'Dan'], [5, 'Eve']]) people[id] = await member(id, name);
});
after(() => ctx.close());

async function member(id, nickname) {
  const start = await fetch(`${ctx.base}/auth/start`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inviteCode: 'first' }),
  });
  const pl = start.headers.getSetCookie().find((c) => c.startsWith('pl=')).split(';')[0];
  const state = new URL((await start.json()).url).searchParams.get('state');
  const cb = await fetch(`${ctx.base}/auth/callback?code=code-${id}&state=${state}&scope=activity:read`, { headers: { Cookie: pl }, redirect: 'manual' });
  const sid = cb.headers.getSetCookie().find((c) => c.startsWith('sid=')).split(';')[0];
  const call = async (method, p, json) => {
    const res = await fetch(ctx.base + p, {
      method, headers: { Cookie: sid, ...(json ? { 'Content-Type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined,
    });
    return (await res.json());
  };
  await call('POST', '/api/me', { nickname, shareOptIn: true });
  return call;
}
const earned = async (id) => (await people[id]('GET', '/api/awards')).awards.filter((a) => a.earnedAt).map((a) => a.id);
const friendsOn = async (id, award) => (await people[id]('GET', '/api/awards')).awards.find((a) => a.id === award).friends;

test('a webhook run earns awards, and the number shows until Awards is opened', async () => {
  // 10 km in 50 min, 1 minute into the week (midnight): 24 Sweat, pace 5, before the rooster.
  ctx.mock.addActivity({ id: 901, athleteId: 1, start: week.start + 60_000, sportType: 'Run', name: 'Secret', distance: 10_000, movingTime: 3000 });
  const hook = () => fetch(`${ctx.base}/webhook`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ object_type: 'activity', aspect_type: 'create', object_id: 901, owner_id: 1, updates: {} }),
  });
  await hook(); await ctx.host.idle();
  await hook(); await ctx.host.idle(); // Strava repeats itself: still earned once
  assert.deepEqual(await earned(1), ['first-sweat', 'rooster', 'pace-five']);
  assert.equal((await people[1]('GET', '/api/leaderboard')).newAwards, 3);
  assert.equal((await people[2]('GET', '/api/leaderboard')).newAwards, 0);

  // Only what was shown is marked; nonsense is ignored.
  assert.deepEqual(await people[1]('POST', '/api/awards/seen', { ids: ['first-sweat', 'nope'] }), { newAwards: 2 });
  assert.deepEqual(await people[1]('POST', '/api/awards/seen', { ids: 'x' }), { newAwards: 2 });
  assert.deepEqual(await people[1]('POST', '/api/awards/seen', { ids: ['rooster', 'pace-five'] }), { newAwards: 0 });
});

test("friends' awards follow the sharing switches", async () => {
  assert.deepEqual(await friendsOn(2, 'first-sweat'), ['Ann']); // from weekly totals
  assert.deepEqual(await friendsOn(2, 'rooster'), []); // from an activity: Ann hasn't shared those
  await people[1]('POST', '/api/me', { nickname: 'Ann', shareOptIn: true, shareActivities: true });
  assert.deepEqual(await friendsOn(2, 'rooster'), []); // Bob hasn't either
  await people[2]('POST', '/api/me', { nickname: 'Bob', shareOptIn: true, shareActivities: true });
  assert.deepEqual(await friendsOn(2, 'rooster'), ['Ann']);
  await people[2]('POST', '/api/me', { nickname: 'Bob', shareOptIn: false });
  assert.deepEqual(await friendsOn(2, 'first-sweat'), []);
  await people[2]('POST', '/api/me', { nickname: 'Bob', shareOptIn: true, shareActivities: false });
});

test('awards belong to the account, not the room', async () => {
  await createRoom(ctx.services().db, { name: 'Other', code: 'other' });
  await people[1]('POST', '/api/rooms/join', { code: 'other' });
  assert.deepEqual(await earned(1), ['first-sweat', 'rooster', 'pace-five']);
  await people[1]('POST', '/api/rooms/leave', { id: 2 });
  assert.deepEqual(await earned(1), ['first-sweat', 'rooster', 'pace-five']);
});

test('Well Done comes straight after the sync that passes 150% of the target', async () => {
  const svc = ctx.services();
  insertActivity(ctx.db, { id: 6900, athleteId: 5, name: '', sportType: 'Run', startDate: week.start + 43_200_000, distance: 15_000, movingTime: 5400, fetchedAt: Date.now() });
  ctx.db.prepare("UPDATE targets SET sweat_value = 25 WHERE room_id = 1 AND status = 'active'").run();
  assert.deepEqual(await svc.awards.check(5, week), ['first-sweat']);
  ctx.db.prepare("UPDATE targets SET sweat_value = 20 WHERE room_id = 1 AND status = 'active'").run();
  assert.deepEqual(await svc.awards.check(5, week), ['well-done']);
  ctx.db.prepare('DELETE FROM activities WHERE id = 6900').run();
  ctx.db.prepare('DELETE FROM awards WHERE athlete_id = 5').run();
});

test('Twins goes to both friends when Strava lists the run as a group one', async () => {
  const svc = ctx.services();
  const start = week.start + 30 * 3_600_000;
  const twins = () => ctx.db.prepare("SELECT athlete_id FROM awards WHERE award_id = 'twins' ORDER BY athlete_id").all().map((r) => r.athlete_id);
  const run = (id, athleteId, o = {}) => insertActivity(ctx.db, { id, athleteId, name: '', sportType: 'Run', startDate: start, distance: 6000, movingTime: 2400, fetchedAt: Date.now(), ...o });
  const set = (sql) => ctx.db.prepare(sql).run();
  run(6801, 3);
  run(6802, 4, { startDate: start + 120_000, distance: 5900 });
  assert.deepEqual(await svc.awards.check(4, week), []); // same time, but Strava says both were alone
  set('UPDATE activities SET together = 1 WHERE id = 6802');
  for (const [change, undo] of [
    ['distance = 4000', 'distance = 5900'], // too different
    ["sport_type = 'Ride'", "sport_type = 'Run'"],
    [`start_date = ${start + 20 * 60_000}`, `start_date = ${start + 120_000}`],
    ['moving_time = 600', 'moving_time = 2400'], // 35 km/h
  ]) {
    set(`UPDATE activities SET ${change} WHERE id = 6802`);
    assert.deepEqual(await svc.awards.check(4, week), [], change);
    assert.deepEqual(await svc.awards.check(3, week), [], change);
    set(`UPDATE activities SET ${undo} WHERE id = 6802`);
  }
  set('UPDATE room_members SET share_opt_in = 0 WHERE athlete_id = 3'); // Cat isn't sharing
  assert.deepEqual(await svc.awards.check(4, week), []);
  set('UPDATE room_members SET share_opt_in = 1 WHERE athlete_id = 3');
  assert.deepEqual(twins(), []);
  // Cat's upload came first, so only Dan's says it was a group run. Both get it.
  assert.deepEqual(await svc.awards.check(4, week), ['twins']);
  assert.deepEqual(twins(), [3, 4]);
  assert.deepEqual(await svc.awards.check(3, week), []);
  // A short walk together counts too, from 500 m.
  set("DELETE FROM awards WHERE award_id = 'twins'");
  set("UPDATE activities SET sport_type = 'Walk', distance = 490, moving_time = 480 WHERE id IN (6801, 6802)");
  assert.deepEqual(await svc.awards.check(3, week), []);
  set('UPDATE activities SET distance = 900, moving_time = 821 WHERE id IN (6801, 6802)');
  assert.deepEqual(await svc.awards.check(3, week), ['twins']);
  assert.deepEqual(twins(), [3, 4]);
  // Eve joins another day's run with Dan, who already has it.
  set('DELETE FROM activities WHERE id IN (6801, 6802)');
  run(6803, 4, { startDate: start + 86_400_000 });
  run(6804, 5, { startDate: start + 86_400_000 });
  set('UPDATE activities SET together = 1 WHERE id = 6804');
  assert.deepEqual(await svc.awards.check(4, week), []);
  assert.deepEqual(twins(), [3, 4, 5]);
  set('DELETE FROM activities WHERE id BETWEEN 6801 AND 6804');
  set("DELETE FROM awards WHERE award_id = 'twins'");
});

test('The Traveller needs 3 countries, then forgets them', async () => {
  const svc = ctx.services();
  const countries = () => ctx.db.prepare('SELECT country FROM award_countries WHERE athlete_id = 5 ORDER BY country').all().map((r) => r.country);
  ctx.db.prepare("INSERT INTO awards (athlete_id, award_id, earned_at) VALUES (5, 'first-sweat', 1)").run();
  insertActivity(ctx.db, { id: 6950, athleteId: 5, name: '', sportType: 'Run', startDate: week.start + 43_200_000, distance: 10_000, movingTime: 3600, fetchedAt: Date.now() });
  const fly = (country) => ctx.db.prepare('UPDATE activities SET country = ? WHERE id = 6950').run(country);
  for (const [to, expected] of [['AU', ['AU']], ['VN', ['AU', 'VN']], ['VN', ['AU', 'VN']], [null, ['AU', 'VN']]]) {
    fly(to);
    assert.deepEqual(await svc.awards.check(5, week), []);
    assert.deepEqual(countries(), expected);
  }
  fly('JP');
  assert.deepEqual(await svc.awards.check(5, week), ['traveller']);
  assert.deepEqual(countries(), []);
  assert.deepEqual(await svc.awards.check(5, week), []); // nothing more is kept
  assert.deepEqual(countries(), []);
  ctx.db.prepare('DELETE FROM activities WHERE id = 6950').run();
  ctx.db.prepare('DELETE FROM awards WHERE athlete_id = 5').run();
});

test('closing the week gives the winner awards and moves the account streaks', async () => {
  const prev = currentWeek('UTC', week.start - 1);
  const before1 = currentWeek('UTC', prev.start - 1);
  const before2 = currentWeek('UTC', before1.start - 1);
  ctx.db.prepare("INSERT OR REPLACE INTO app_state (key, value) VALUES ('recap_week', ?)").run(String(prev.start));
  ctx.db.prepare('UPDATE room_members SET joined_at = ?').run(prev.start - 1000);
  // Bob won the last two weeks, has 4 good weeks, Cat missed 2.
  for (const w of [before1, before2]) for (const id of [1, 2, 3, 4, 5]) {
    ctx.db.prepare('INSERT INTO season_weeks (week_start, season, room_id, athlete_id, won, hit) VALUES (?, 2026, 1, ?, ?, 0)').run(w.start, id, id === 2 ? 1 : 0);
  }
  ctx.db.prepare('UPDATE athletes SET sweat_streak = 4 WHERE id = 2').run();
  ctx.db.prepare('UPDATE athletes SET sweat_misses = 2 WHERE id IN (3, 4)').run();
  ctx.db.prepare('UPDATE athletes SET bare_streak = 4 WHERE id IN (2, 3)').run();
  let id = 7000;
  const add = (athleteId, km, minutes, day = 0) => insertActivity(ctx.db, {
    id: ++id, athleteId, name: '', sportType: 'Run', startDate: prev.start + (day + 0.5) * 86_400_000, distance: km * 1000, movingTime: minutes * 60, fetchedAt: Date.now(),
  });
  add(2, 17, 85); // Bob: 40.8 Sweat, the winner
  add(3, 10.2, 61); // Cat: 20.5 Sweat
  add(4, 2, 12);
  add(5, 5, 30, 4); // Eve: 10 Sweat on Friday, 24.2 on Sunday: 70.8% at the weekend
  add(5, 10.9, 58.9, 6);
  await ctx.services().weekly.closeWeekIfNeeded(week.start + 60_000);
  assert.deepEqual(await earned(2), ['first-sweat', 'mvp', 'well-done', 'pool-party', 'three-peat']);
  assert.deepEqual(await earned(3), ['first-sweat', 'ghost', 'potato']);
  assert.deepEqual(await earned(5), ['first-sweat', 'whisker', 'well-done']); // 35 Sweat
  assert.deepEqual(await earned(4), []);
  const counts = ctx.db.prepare('SELECT id, sweat_streak AS s, sweat_misses AS m, bare_streak AS b FROM athletes WHERE id IN (2, 3, 4) ORDER BY id').all();
  assert.deepEqual(counts.map((r) => [r.s, r.m, r.b]), [[5, 0, 0], [1, 0, 5], [0, 3, 0]]);
});

test('disconnecting deletes your awards', async () => {
  await people[2]('POST', '/api/disconnect', {});
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM awards WHERE athlete_id = 2').get().n, 0);
});
