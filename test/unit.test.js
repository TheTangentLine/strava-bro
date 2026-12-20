import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sportFilter, TRACKED_TYPES, normaliseSport, athleteKey } from '../src/leaderboard.js';
import { defaultNickname, cleanNickname } from '../src/names.js';
import { toActivityRow, upsertActivities } from '../src/sync.js';
import { countryOf } from '../src/countries.js';
import { stripJsonc, readWranglerConfig } from '../dev/jsonc.js';
import { parseHeadersFile } from '../dev/node-host.js';
import { CRON } from '../src/jobs.js';
import { loadConfig, ConfigError } from '../src/config.js';
import {
  formatDuration, formatDistance, rankEntries, gapLine, initials, formatSweat, formatMetric, goalProgress, resetLabel,
} from '../public/format.js';
import { activitySweat, tooFast, goalHit, describeGoal, formatSweat as serverFormatSweat } from '../src/goal.js';

test('Sweat: the SWEAT.md reference points and worked examples', () => {
  const sweat = (km, minutes, elevation = 0) => activitySweat({ distance: km * 1000, movingTime: minutes * 60, elevation });
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} ≠ ${b}`);
  near(sweat(1, 12), 1);    // 1 km walked at 12:00/km
  near(sweat(1, 6), 2);     // 1 km run at 6:00/km
  near(sweat(5, 75), 4);    // §5.1
  near(sweat(5, 35), 60 / 7);
  near(sweat(10, 40), 30);
  // Elevation weight λ = 5 in this app (SWEAT.md v1.0 has 10): 100 m over 5 km is +10%.
  near(sweat(5, 60, 100), 5.5);
  near(sweat(5, 30, 300), 13);
  near(sweat(5, 60, 200), 6);
  assert.equal(sweat(5, 0), 0);  // no moving time
  assert.equal(sweat(0, 30), 0);
  near(sweat(5, 30, -50), 10);   // bad elevation counts as flat
  // Over 25 km/h on average scores nothing (a bus with the watch on); exactly 25 still counts.
  assert.equal(sweat(20, 20), 0);   // 60 km/h
  near(sweat(25, 60), 125);         // 25 km/h
  assert.equal(sweat(25.1, 60), 0);
  assert.equal(tooFast({ distance: 20000, movingTime: 1200 }), true);
  assert.equal(tooFast({ distance: 5000, movingTime: 1800 }), false);
  // 25 Sweat is 12.5 km of running at pace 6 in one go.
  near(sweat(12.5, 75), 25);
});

test('Sweat goal and formatting', () => {
  assert.equal(goalHit({ sweat: 30 }, { sweat: 29.9999999 }), true);
  assert.equal(goalHit({ sweat: 30 }, { sweat: 29.95 }), false);
  assert.equal(goalHit(null, { sweat: 100 }), false);
  assert.equal(describeGoal({ sweat: 30 }), '30 Sweat');
  // Never rounded up, so "30.0" only shows once 30 is reached.
  assert.equal(formatSweat(29.96, 'en-US'), '29.9 Sweat');
  assert.equal(formatSweat(29.9999999, 'en-US'), '30.0 Sweat');
  assert.equal(formatSweat(0, 'en-US'), '0.0 Sweat');
  assert.equal(serverFormatSweat(12.36), '12.3 Sweat');
  assert.equal(formatMetric('sweat', 8.57, 'en-US'), '8.5 Sweat');
  assert.equal(goalProgress({ sweat: 30 }, { sweat: 15 }), 0.5);
  assert.equal(goalProgress({ sweat: 30 }, { sweat: 45 }), 1);
});

test('sportFilter: run and walk lists', () => {
  assert.match(sportFilter('run').sql, /^sport_type IN \(/);
  assert.deepEqual(sportFilter('run').params, ['Run', 'TrailRun', 'VirtualRun']);
  assert.deepEqual(sportFilter('walk').params, ['Walk', 'Hike']);
});

test('sportFilter: all and unknown values mean every run and walk', () => {
  assert.deepEqual(sportFilter('all').params, TRACKED_TYPES);
  assert.deepEqual(sportFilter('bogus').params, TRACKED_TYPES);
  assert.deepEqual(sportFilter(undefined).params, TRACKED_TYPES);
  assert.equal(normaliseSport('bogus'), 'all');
  assert.equal(normaliseSport('ride'), 'all');
  assert.equal(normaliseSport('walk'), 'walk');
});

test('athleteKey is 12 hex characters and stable', () => {
  assert.match(athleteKey(101), /^[0-9a-f]{12}$/);
  assert.equal(athleteKey(101), athleteKey(101));
  assert.notEqual(athleteKey(101), athleteKey(102));
});

test('defaultNickname', () => {
  assert.equal(defaultNickname('Sam', 'Kim'), 'Sam K.');
  assert.equal(defaultNickname('Sam', ''), 'Sam');
  assert.equal(defaultNickname('Sam', undefined), 'Sam');
  assert.equal(defaultNickname('', ''), 'Athlete');
  assert.equal(defaultNickname(undefined, undefined), 'Athlete');
  assert.equal(defaultNickname('Bartholomew-Maximilian Alexander', 'Smith').length <= 24, true);
});

test('cleanNickname trims, collapses spaces, enforces 1 to 24 characters', () => {
  assert.equal(cleanNickname('  Sam   K.  '), 'Sam K.');
  assert.equal(cleanNickname('   '), null);
  assert.equal(cleanNickname(''), null);
  assert.equal(cleanNickname('x'.repeat(24)), 'x'.repeat(24));
  assert.equal(cleanNickname('x'.repeat(25)), null);
  assert.equal(cleanNickname(42), null);
});

test('toActivityRow keeps only the needed fields, and skips private activities and other sports', () => {
  const row = toActivityRow({
    id: 5, name: 'n'.repeat(300), sport_type: 'TrailRun', type: 'Run', start_date: '2026-12-15T20:30:00Z',
    distance: 8210, moving_time: 2640, total_elevation_gain: 45, map: { polyline: 'x' }, average_heartrate: 150,
    start_latlng: [10.8, 106.7], start_date_local: '2026-12-16T03:30:00Z', timezone: '(GMT+07:00) Asia/Ho_Chi_Minh', athlete_count: 2,
  }, 101, 1000);
  assert.deepEqual(Object.keys(row).sort(),
    ['athleteId', 'country', 'distance', 'elevation', 'fetchedAt', 'id', 'movingTime', 'name', 'sportType', 'startDate', 'together', 'utcOffset']);
  assert.deepEqual([row.country, row.together, row.utcOffset], ['VN', 1, 7 * 3600]);
  assert.equal(toActivityRow({ id: 12, type: 'Run', start_date: '2026-12-15T20:30:00Z' }, 1).utcOffset, null);
  assert.equal(row.elevation, 45);
  assert.equal(toActivityRow({ id: 11, type: 'Run', start_date: '2026-12-15T20:30:00Z', total_elevation_gain: -3 }, 1).elevation, 0);
  assert.equal(row.name.length, 200);
  assert.equal(row.sportType, 'TrailRun');
  assert.equal(row.startDate, Date.parse('2026-12-15T20:30:00Z'));
  assert.equal(toActivityRow({ id: 6, type: 'Walk', start_date: '2026-12-15T20:30:00Z' }, 1).sportType, 'Walk');
  assert.equal(toActivityRow({ id: 9, sport_type: 'Ride', start_date: '2026-12-15T20:30:00Z' }, 1), null);
  assert.equal(toActivityRow({ id: 10, sport_type: 'Swim', start_date: '2026-12-15T20:30:00Z' }, 1), null);
  assert.equal(toActivityRow({ id: 7, private: true, start_date: '2026-12-15T20:30:00Z' }, 1), null);
  assert.equal(toActivityRow({ id: 8, visibility: 'only_me', start_date: '2026-12-15T20:30:00Z' }, 1), null);
});

test('countryOf reads the country from Strava\'s time zone', () => {
  assert.equal(countryOf('(GMT+10:00) Australia/Brisbane'), 'AU');
  assert.equal(countryOf('(GMT+07:00) Asia/Saigon'), 'VN'); // an older name
  assert.equal(countryOf('(GMT+00:00) Iceland'), 'IS');
  assert.equal(countryOf('(GMT+00:00) UTC'), null);
  assert.equal(countryOf(undefined), null);
});

test('loadConfig fails fast on missing settings and bad time zones', () => {
  assert.throws(() => loadConfig({}), ConfigError);
  const env = {
    BASE_URL: 'https://box.example.ts.net/', STRAVA_CLIENT_ID: '1', STRAVA_CLIENT_SECRET: 's',
    STRAVA_WEBHOOK_VERIFY_TOKEN: 'v', INVITE_CODE: 'blue-otter-42',
  };
  const c = loadConfig(env);
  assert.equal(c.baseUrl, 'https://box.example.ts.net');
  assert.equal(c.secureCookies, true);
  assert.equal(c.reconcileHours, 6);
  assert.equal(c.logLevel, 'info');
  assert.equal(c.subscriptionId, null);
  assert.throws(() => loadConfig({ ...env, LEADERBOARD_TZ: 'Mars/Olympus' }), ConfigError);
  assert.equal(loadConfig({ ...env, BASE_URL: 'http://localhost:3000' }).secureCookies, false);
});

test('formatting', () => {
  assert.equal(formatDuration(18420), '5h 07m');
  // Midnight in Vietnam, seen from Brisbane.
  assert.equal(resetLabel('2026-12-20T17:00:00Z', 'en-AU', 'Australia/Brisbane').toLowerCase().replace(/\s+/g, ' '), 'monday 3:00 am');
  assert.equal(formatDuration(3599), '1h 00m');
  assert.equal(formatDuration(2880), '48m');
  assert.equal(formatDuration(0), '0m');
  assert.equal(formatDistance(42310.5, 'en-US'), '42.3 km');
  assert.equal(formatDistance(0, 'en-US'), '0.0 km');
});

test('rankEntries and gapLine', () => {
  const entries = [
    { key: 'a', nickname: 'Alex T.', isYou: false, distance: 20400 },
    { key: 'b', nickname: 'You', isYou: true, distance: 38100 },
    { key: 'c', nickname: 'Sam K.', isYou: false, distance: 42300 },
  ];
  const ranked = rankEntries(entries, 'distance');
  assert.deepEqual(ranked.map((e) => e.nickname), ['Sam K.', 'You', 'Alex T.']);
  assert.equal(ranked[0].share, 1);
  assert.equal(gapLine(ranked, 'distance', 'en-US'), "You're 4.2 km behind Sam K.");

  const leading = rankEntries([{ ...entries[0] }, { ...entries[1], distance: 50000 }], 'distance');
  assert.equal(gapLine(leading, 'distance', 'en-US'), 'Leading by 29.6 km');

  const tied = rankEntries([{ ...entries[0], distance: 38100 }, entries[1]], 'distance');
  assert.equal(gapLine(tied, 'distance', 'en-US'), 'Tied with Alex T.');
  assert.deepEqual(tied.map((e) => e.rank), [1, 1]);

  const counts = rankEntries([
    { key: 'a', nickname: 'A', isYou: false, activities: 3 },
    { key: 'b', nickname: 'B', isYou: true, activities: 1 },
  ], 'activities');
  assert.equal(gapLine(counts, 'activities', 'en-US'), "You're 2 activities behind A");
});

test('initials', () => {
  assert.equal(initials('Sam K.'), 'SK');
  assert.equal(initials('alex'), 'A');
  assert.equal(initials('Mary Jo Smith'), 'MS');
  assert.equal(initials('!!!'), '?');
});

test('upsertActivities: 8 rows per statement, under D1\'s 100 bound parameters', () => {
  const made = [];
  const db = { stmt: (sql, ...params) => (made.push({ sql, params }), made.at(-1)) };
  const row = (id) => ({ id, athleteId: 1, name: '', sportType: 'Run', startDate: 1, distance: 1, movingTime: 1, elevation: 0, country: null, together: 0, utcOffset: null, fetchedAt: 1 });
  upsertActivities(db, Array.from({ length: 30 }, (_, i) => row(i + 1)));
  assert.deepEqual(made.map((m) => m.params.length), [96, 96, 96, 72]);
  assert.equal(upsertActivities(db, []).length, 0);
});

test('stripJsonc keeps strings, drops comments and trailing commas', () => {
  const text = `{
    // comment
    "a": "http://x.dev/*not a comment*/", /* block */
    "b": [1, 2,],
  }`;
  assert.deepEqual(JSON.parse(stripJsonc(text)), { a: 'http://x.dev/*not a comment*/', b: [1, 2] });
});

test('wrangler.jsonc: routes, crons and bindings the code relies on', () => {
  const w = readWranglerConfig();
  assert.equal(w.main, 'src/index.js');
  assert.ok(w.compatibility_flags.includes('nodejs_compat'));
  assert.deepEqual(w.assets.run_worker_first, ['/api/*', '/auth/*', '/webhook', '/healthz']);
  assert.equal(w.d1_databases[0].binding, 'DB');
  assert.deepEqual(w.triggers.crons, [CRON]);
  for (const secret of ['STRAVA_CLIENT_SECRET', 'STRAVA_WEBHOOK_VERIFY_TOKEN', 'INVITE_CODE']) {
    assert.equal(secret in w.vars, false, `${secret} must be a secret, not a var`);
  }
});

test('parseHeadersFile', () => {
  const rules = parseHeadersFile('# c\n/*\n  A: 1\n/x/*\n  B: two: parts\n');
  assert.equal(rules.length, 2);
  assert.ok(rules[0].match.test('/anything/at/all.js'));
  assert.deepEqual(rules[1].headers, [['B', 'two: parts']]);
  assert.ok(!rules[1].match.test('/y/z'));
});
