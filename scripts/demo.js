// Runs the real Worker (in Node, routed like Cloudflare, on an in-memory D1) against the
// mock Strava from the tests, with made-up friends, so you can click through every screen
// without a Strava or Cloudflare account.
//   npm run demo            → http://localhost:3000
//   npm run demo -- --lan   → also reachable from your phone on the same Wi-Fi
// Room codes: demo (Weekend crew) and work (Work crew). Nothing is kept when you stop it.
import os from 'node:os';
import { startMockStrava } from '../test/mock-strava.js';
import { createD1 } from '../dev/d1-shim.js';
import { startHost } from '../dev/node-host.js';
import { configFor } from '../src/config.js';
import { currentWeek, localWeek, offsetMs } from '../src/time.js';
import { b64url } from '../src/push.js';
import { seasonOf } from '../src/weekly.js';
import { createRoomStatements } from '../src/rooms.js';

const lan = process.argv.includes('--lan');
const port = Number(process.env.PORT) || 3000;
const lanIp = Object.values(os.networkInterfaces()).flat()
  .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
const host = lan && lanIp ? lanIp : 'localhost';

const mock = await startMockStrava();
const d1 = createD1(':memory:');
// Fresh push keys each run, so the Notifications switch in Settings works in a browser that supports it.
const vapidKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
const db = d1.raw;
const env = {
  DB: d1.DB,
  BASE_URL: `http://${host}:${port}`,
  STRAVA_CLIENT_ID: 'demo',
  STRAVA_CLIENT_SECRET: 'demo',
  STRAVA_WEBHOOK_VERIFY_TOKEN: 'demo',
  INVITE_CODE: 'demo',
  LEADERBOARD_TZ: process.env.LEADERBOARD_TZ || 'Australia/Brisbane',
  LOG_LEVEL: 'error',
  VAPID_PUBLIC_KEY: b64url.encode(await crypto.subtle.exportKey('raw', vapidKeys.publicKey)),
  VAPID_PRIVATE_KEY: (await crypto.subtle.exportKey('jwk', vapidKeys.privateKey)).d,
  STRAVA_OAUTH_BASE: mock.oauthBase,
  STRAVA_API_BASE: mock.apiBase,
};
const config = configFor(env);

// ---------- made-up week ----------

const week = currentWeek(config.timeZone);
const now = Date.now();
// Spread activities over the part of the week that has already happened.
const when = (fraction) => week.start + Math.min(fraction * (now - week.start), now - week.start - 60_000);
let nextId = 1000;

// You (athlete 1) sign in through the Join screen; Strava (the mock) holds your activities.
mock.setAthlete(1, 'Kha', 'Truong');
for (const [f, sportType, name, km, min, elev, people = 1] of [
  [0.10, 'Run', 'Morning Run', 8.2, 44, 45],
  [0.35, 'Walk', 'Evening Walk', 4.6, 52, 30],
  [0.45, 'Ride', 'Hill Ride (not counted)', 30.0, 72, 410],
  [0.60, 'Walk', 'Lunch Walk', 3.1, 38, 12],
  [0.20, 'Walk', 'Walk to work', 1.2, 15, 5],
  [0.40, 'Walk', 'Walk to work', 1.2, 15, 5],
  [0.55, 'Walk', 'Walk home', 1.3, 16, 4],
  [0.75, 'Walk', 'Walk to work', 1.2, 14, 5],
  [0.85, 'Run', 'Easy Run', 5.4, 31, 20, 2], // with Jo: refresh after joining to earn Twins
]) {
  mock.addActivity({ id: ++nextId, athleteId: 1, start: when(f), sportType, name, distance: km * 1000, movingTime: min * 60, elevation: elev, athlete_count: people });
}

// Two rooms: room 1 (from the migrations) gets the code "demo", and a second room "work".
// Sign in with "demo", then join "work" from the Rooms screen (tap the room name on the board).
db.prepare("UPDATE rooms SET invite_code = 'demo', name = 'Weekend crew' WHERE id = 1").run();
for (const [sql, params] of createRoomStatements({ name: 'Work crew', code: 'work', now })) db.prepare(sql).run(...params);
const workRoom = db.prepare("SELECT id FROM rooms WHERE invite_code = 'work'").get().id;

// Friends are put straight into the database.
const friends = [
  [2, 'Sam K.', [['Run', 12.1, 61, 80], ['Run', 10.4, 55, 40]]],
  [3, 'Alex T.', [['Walk', 8.4, 96, 50], ['Walk', 5.2, 60, 20]]],
  [4, 'Jo P.', [['Walk', 6.3, 75, 30], ['Run', 5.0, 29, 15, 0.85]]],
  [5, 'Mia R.', [['Hike', 9.8, 160, 640]]],
  [6, 'Ben L.', []],
];
const addAthlete = db.prepare(`
  INSERT INTO athletes (id, nickname, share_opt_in, onboarded, access_token, refresh_token, expires_at, last_sync_at, created_at)
  VALUES (?, ?, 1, 1, ?, ?, 4000000000, ?, ?)`);
const addActivity = db.prepare(`
  INSERT INTO activities (id, athlete_id, name, sport_type, start_date, distance, moving_time, elevation, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const addMember = db.prepare(`
  INSERT INTO room_members (room_id, athlete_id, nickname, share_opt_in, share_activities, onboarded, target_streak, joined_at)
  VALUES (?, ?, ?, 1, 0, 1, 0, ?)`);
for (const [id, nickname, acts] of friends) {
  addAthlete.run(id, nickname, `demo-${id}`, `demo-${id}`, now - 5 * 60_000, now);
  addMember.run(1, id, nickname, now - 70 * 86_400_000);
  acts.forEach(([sportType, km, min, elev, f], i) => addActivity.run(
    ++nextId, id, sportType, sportType, when(f ?? (i + 1) / (acts.length + 1)), km * 1000, min * 60, elev, now));
}

// Jo and Ben are in Work crew too, with Priya (only there), under their work names.
mock.setAthlete(7, 'Priya', 'S');
addAthlete.run(7, 'Priya S.', 'demo-7', 'demo-7', now - 5 * 60_000, now);
addActivity.run(++nextId, 7, 'Run', 'Run', when(0.5), 7.5 * 1000, 41 * 60, 35, now);
for (const [id, nickname] of [[4, 'Jo Park'], [6, 'Ben'], [7, 'Priya S.']]) addMember.run(workRoom, id, nickname, now - 20 * 86_400_000);

// Sam, Alex and Mia also share their activity lists in Weekend crew (turn it on in Settings to see them from People).
db.prepare('UPDATE room_members SET share_activities = 1 WHERE room_id = 1 AND athlete_id IN (2, 3, 5)').run();

// The group target (20 Sweat, the starting target), and Sam's proposal to raise it to 25 Sweat: Sam and Alex
// agree, Ben declined, and it needs 4 of 6. Agree on the board to help it along.
const addTarget = db.prepare(`INSERT INTO targets (metric, value, sweat_value, proposed_by, status, created_at, decided_at)
                              VALUES ('distance', ?, ?, ?, ?, ?, ?)`);
db.prepare('DELETE FROM targets WHERE room_id = 1').run(); // replaces the starting target from migration 0008
addTarget.run(20, 20, 3, 'active', now - 3 * 86_400_000, now - 2 * 86_400_000);
const { lastInsertRowid: proposal } = addTarget.run(25, 25, 2, 'pending', now - 3_600_000, null);
for (const [id, vote] of [[2, 'agree'], [3, 'agree'], [6, 'decline']]) {
  db.prepare('INSERT INTO target_votes (target_id, athlete_id, vote, voted_at) VALUES (?, ?, ?, ?)').run(proposal, id, vote, now);
}

// Last week: a recap card (Sam won) and some target streaks.
const openWeek = localWeek(now + offsetMs(config.timeZone, now)); // weeks are stored as wall-clock times
const prevWeek = localWeek(openWeek.start - 1);
const addResult = db.prepare(`
  INSERT INTO weekly_results (week_start, room_id, athlete_id, shared, distance, moving_time, activities, sweat, target_sweat, hit)
  VALUES (?, 1, ?, 1, ?, ?, ?, ?, 20, ?)`);
for (const [id, km, min, n, sweat, streak, hit] of [[2, 27.4, 150, 4, 61.2, 3, 1], [3, 21.0, 230, 3, 31.5, 1, 1], [4, 12.5, 90, 2, 21.4, 0, 0], [5, 22.8, 300, 2, 30.6, 2, 1], [6, 4.1, 40, 1, 5.0, 0, 0]]) {
  addResult.run(prevWeek.start, id, km * 1000, min * 60, n, sweat, hit);
  db.prepare('UPDATE room_members SET target_streak = ? WHERE room_id = 1 AND athlete_id = ?').run(streak, id);
}
db.prepare("INSERT INTO app_state (key, value) VALUES ('recap_week', ?)").run(String(openWeek.start));

// Winners history: 8 weeks of winners and target hits, matching the streaks above.
const addSeasonWeek = db.prepare('INSERT INTO season_weeks (week_start, season, room_id, athlete_id, won, hit) VALUES (?, ?, 1, ?, ?, ?)');
const seasonHistory = [ // [winner, people who hit the target], most recent week first
  [2, [2, 3, 5]], [5, [2, 5]], [2, [2]], [3, [3, 5]], [2, [2, 3]], [4, [2, 4, 5]], [5, [2, 5]], [2, [2, 3, 4]],
];
let seasonWeek = prevWeek;
for (const [winner, hits] of seasonHistory) {
  const season = seasonOf(seasonWeek.start);
  for (const id of [2, 3, 4, 5, 6]) addSeasonWeek.run(seasonWeek.start, season, id, id === winner ? 1 : 0, hits.includes(id) ? 1 : 0);
  seasonWeek = localWeek(seasonWeek.start - 1);
}

// Friends already have some awards. Yours come from your first sync.
for (const [id, list] of [[2, ['first-sweat', 'mvp', 'pace-five']], [3, ['first-sweat', 'snail']], [5, ['first-sweat', 'mvp', 'mountain', 'ghost', 'traveller']]]) {
  for (const a of list) db.prepare('INSERT INTO awards (athlete_id, award_id, earned_at, seen_at) VALUES (?, ?, ?, ?)').run(id, a, prevWeek.end, now);
}

const server = await startHost({ env, port, hostname: lan ? '0.0.0.0' : '127.0.0.1' });
console.log(`\nDemo running at http://${host}:${port}`);
console.log('Room codes: demo (Weekend crew), work (Work crew)   (the fake Strava approves you straight away)');
console.log('Ctrl+C to stop. Nothing is kept.\n');

process.on('SIGINT', async () => {
  await server.close();
  d1.close();
  await mock.close();
  process.exit(0);
});
