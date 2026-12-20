// Awards: which ones an account has earned. They're checked after every sync (the ones a week's
// activities can earn) and when the week closes (the ones that need the final result).
// Only the fact that it was earned is kept, never the activity. Once earned, it stays.
import { AWARDS } from '../public/award-list.js';
import { SPORT_GROUPS } from './leaderboard.js';
import { activitySweat, MAX_SWEAT_KMH, tooFast } from './goal.js';
import { localParts } from './time.js';

/** Sweat that counts as a good week, in every room, whatever its target. */
export const AWARD_SWEAT = 20;
/** Winning only counts in a room with at least this many people sharing that week. */
export const MIN_TEAM = 5;
/** Well Done: this many times a room's target. Targets under AWARD_SWEAT don't count, or it'd be easy. */
export const WELL_DONE = 1.5;
export const MARATHON_M = 42_195;
export const HALF_MARATHON_M = 21_097;
/** The Traveller: this many countries, each with a good week in it. */
export const COUNTRIES = 3;
/** Twins: both started within this long of each other, and the shorter activity is at least this much of the longer. */
const TOGETHER_MS = 15 * 60 * 1000;
const TOGETHER_PART = 0.8;
const TOGETHER_MIN_M = 500;
const EPSILON = 1e-6; // sums of floats
const ROWS_PER_INSERT = 33; // 3 parameters each, under D1's 100
const RUNS_AND_WALKS = [...SPORT_GROUPS.run, ...SPORT_GROUPS.walk].map((s) => `'${s}'`).join(', ');

const isRun = (a) => SPORT_GROUPS.run.includes(a.sport_type);
const isWalk = (a) => SPORT_GROUPS.walk.includes(a.sport_type);
export const goodWeek = (sweat) => sweat + EPSILON >= AWARD_SWEAT;

/** Awards this week's activities earn, given the streak and misses up to last week. */
export function awardsFromActivities(activities, { streak = 0, misses = 0, target = null, timeZone }) {
  const out = [];
  // Over 25 km/h is a car or a bike, as for Sweat.
  const real = activities.map((a) => ({ ...a, movingTime: a.moving_time })).filter((a) => a.movingTime > 0 && !tooFast(a));
  const beforeRooster = (a) => {
    // On their own clock: the board's time zone may be another one.
    const { hour, minute } = a.utc_offset == null
      ? localParts(timeZone, a.start_date) : localParts('UTC', a.start_date + a.utc_offset * 1000);
    return hour * 60 + minute < 5 * 60 + 30;
  };
  if (real.some((a) => isWalk(a) && a.distance >= 10_000)) out.push('snail');
  if (real.some((a) => isRun(a) && beforeRooster(a))) out.push('rooster');
  if (real.some((a) => isRun(a) && a.distance >= 5000 && a.movingTime * 1000 <= 300 * a.distance)) out.push('pace-five');
  if (real.some((a) => isRun(a) && a.distance >= HALF_MARATHON_M)) out.push('half');
  if (real.some((a) => isRun(a) && a.distance >= MARATHON_M)) out.push('goat');
  if (real.reduce((n, a) => n + a.elevation, 0) >= 500) out.push('mountain');
  if (real.some((a) => a.partners)) out.push('twins');
  const sweat = real.reduce((n, a) => n + activitySweat(a), 0);
  if (goodWeek(sweat)) out.push(...awardsFromGoodWeek(sweat, { streak, misses, target }));
  return out;
}

/** `target` is the lowest target of their rooms that counts (AWARD_SWEAT or more), or null. */
function awardsFromGoodWeek(sweat, { streak, misses, target }) {
  return [
    'first-sweat',
    ...(streak + 1 >= 5 ? ['pool-party'] : []),
    ...(misses >= 2 ? ['ghost'] : []),
    ...(target >= AWARD_SWEAT && sweat + EPSILON >= WELL_DONE * target ? ['well-done'] : []),
  ];
}

/** Countries with a good week's Sweat in them, from one week's activities. */
export function goodCountries(activities) {
  const sweat = new Map();
  for (const a of activities) {
    if (a.country) sweat.set(a.country, (sweat.get(a.country) ?? 0) + activitySweat({ ...a, movingTime: a.moving_time }));
  }
  return [...sweat].filter(([, n]) => goodWeek(n)).map(([country]) => country);
}

/**
 * SQL for who did `act` (a run or a walk) with them: ids joined by commas, with "+" after the ones who already
 * have Twins, or NULL. Strava must list either run as a group activity (the first one uploaded
 * can still say it was alone), and both must share in the same room. Where they went isn't known.
 */
const PARTNERS_SQL = `
  (SELECT GROUP_CONCAT(DISTINCT p.athlete_id || CASE WHEN EXISTS (
            SELECT 1 FROM awards w WHERE w.athlete_id = p.athlete_id AND w.award_id = 'twins') THEN '+' ELSE '' END)
     FROM room_members me
     JOIN room_members them ON them.room_id = me.room_id AND them.athlete_id <> me.athlete_id
     JOIN activities p ON p.athlete_id = them.athlete_id
      AND p.start_date BETWEEN act.start_date - ${TOGETHER_MS} AND act.start_date + ${TOGETHER_MS}
    WHERE me.athlete_id = act.athlete_id
      AND me.share_opt_in = 1 AND me.onboarded = 1 AND them.share_opt_in = 1 AND them.onboarded = 1
      AND act.sport_type IN (${RUNS_AND_WALKS}) AND p.sport_type IN (${RUNS_AND_WALKS})
      AND (act.together = 1 OR p.together = 1)
      AND MIN(act.distance, p.distance) >= ${TOGETHER_MIN_M}
      AND MIN(act.distance, p.distance) >= ${TOGETHER_PART} * MAX(act.distance, p.distance)
      AND act.distance * 3.6 <= ${MAX_SWEAT_KMH} * act.moving_time
      AND p.distance * 3.6 <= ${MAX_SWEAT_KMH} * p.moving_time)`;

/** A week that only just counts: 20.0 to 20.9 Sweat. */
export const bareWeek = (sweat) => goodWeek(sweat) && sweat + EPSILON < AWARD_SWEAT + 1;

/**
 * Awards from one person's final Sweat for a closed week. `weekend` is how much of it came on
 * Saturday and Sunday; `bare` is how many weeks in a row before this one only just counted.
 */
export function awardsFromWeek(sweat, { streak = 0, misses = 0, bare = 0, weekend = 0, target = null }) {
  if (!goodWeek(sweat)) return [];
  return [
    ...awardsFromGoodWeek(sweat, { streak, misses, target }),
    ...(bareWeek(sweat) && bare + 1 >= 5 ? ['potato'] : []),
    ...(weekend + EPSILON >= 0.7 * sweat ? ['whisker'] : []),
  ];
}

/**
 * Awards for winning a room's closed week: [[athleteId, awardId]]. `shared` is everyone who
 * shared, with their Sweat: the most wins. `earlier` is that room's two weeks before: [{ size, winners }].
 */
export function awardsFromWin(shared, earlier = []) {
  if (shared.length < MIN_TEAM) return [];
  const sorted = [...shared].sort((a, b) => b.sweat - a.sweat);
  const best = sorted[0].sweat;
  if (!(best > 0)) return [];
  const out = [];
  for (const { id } of sorted.filter((r) => r.sweat === best)) {
    out.push([id, 'mvp']);
    if (earlier.length === 2 && earlier.every((w) => w.size >= MIN_TEAM && w.winners.has(id))) out.push([id, 'three-peat']);
  }
  return out;
}

/** Statements that save earned awards. Ones they already have are left alone. */
export function awardStatements(db, pairs, now) {
  const out = [];
  for (let i = 0; i < pairs.length; i += ROWS_PER_INSERT) {
    const chunk = pairs.slice(i, i + ROWS_PER_INSERT);
    out.push(db.stmt(
      `INSERT OR IGNORE INTO awards (athlete_id, award_id, earned_at) VALUES ${chunk.map(() => '(?, ?, ?)').join(', ')}`,
      ...chunk.flatMap(([athleteId, awardId]) => [athleteId, awardId, now])));
  }
  return out;
}

export function createAwards({ config, db, log = console }) {
  /**
   * After a sync: gives the athlete what this week's activities earned, and Twins to whoever went
   * with them. Returns the athlete's new ones. Never fails the caller.
   */
  async function check(athleteId, week, now = Date.now()) {
    try {
      // One query, to leave room in the subrequest budget: a row per activity, or a single
      // row of nulls for someone with none.
      const rows = await db.all(`
        SELECT a.sweat_streak AS streak, a.sweat_misses AS misses,
               (SELECT GROUP_CONCAT(award_id) FROM awards WHERE athlete_id = a.id) AS held,
               (SELECT MIN(t.sweat_value) FROM targets t JOIN room_members m ON m.room_id = t.room_id
                 WHERE m.athlete_id = a.id AND t.status = 'active' AND t.sweat_value >= ${AWARD_SWEAT}) AS target,
               (SELECT GROUP_CONCAT(country) FROM award_countries WHERE athlete_id = a.id) AS countries,
               act.sport_type, act.start_date, act.distance, act.moving_time, act.elevation, act.country, act.utc_offset,
               ${PARTNERS_SQL} AS partners
          FROM athletes a
          LEFT JOIN activities act ON act.athlete_id = a.id AND act.start_date >= ? AND act.start_date < ?
         WHERE a.id = ?`, week.start, week.end, athleteId);
      const activities = rows.filter((r) => r.sport_type);
      if (!activities.length) return [];
      const [{ streak, misses, target, held: heldIds }] = rows;
      const held = new Set((heldIds ?? '').split(','));
      const fresh = awardsFromActivities(activities, { streak, misses, target, timeZone: config.timeZone }).filter((id) => !held.has(id));
      const statements = [];

      // The Traveller: remember each new country, until there are enough.
      const been = new Set((rows[0].countries ?? '').split(',').filter(Boolean));
      const added = held.has('traveller') ? [] : goodCountries(activities).filter((c) => !been.has(c));
      if (been.size + added.length >= COUNTRIES) {
        if (!held.has('traveller')) fresh.push('traveller');
        statements.push(db.stmt('DELETE FROM award_countries WHERE athlete_id = ?', athleteId));
      } else if (added.length) {
        statements.push(db.stmt(`INSERT OR IGNORE INTO award_countries (athlete_id, country)
                                 VALUES ${added.map(() => '(?, ?)').join(', ')}`, ...added.flatMap((c) => [athleteId, c])));
      }

      const partners = new Set(activities.flatMap((a) => (a.partners ?? '').split(',')).filter((p) => p && !p.endsWith('+')));
      const pairs = [...fresh.map((id) => [athleteId, id]), ...[...partners].map((id) => [Number(id), 'twins'])];
      statements.push(...awardStatements(db, pairs, now));
      if (statements.length) await db.batch(statements);
      return fresh;
    } catch (err) {
      log.error(`Award check failed: ${err.message}`);
      return [];
    }
  }

  /** How many awards they haven't looked at yet, for the red number. */
  const unseen = async (athleteId) =>
    (await db.one('SELECT COUNT(*) AS n FROM awards WHERE athlete_id = ? AND seen_at IS NULL', athleteId)).n;

  /**
   * The Awards screen: your own, and who else in this room has each one. Friends' awards follow
   * the sharing switches: the ones from weekly totals when you both share totals, and the ones
   * from activities only when you both share activities too.
   */
  async function list(athleteId, roomId) {
    const [mine, others] = await Promise.all([
      db.all('SELECT award_id AS id, earned_at, seen_at FROM awards WHERE athlete_id = ?', athleteId),
      db.all(`
        SELECT a.award_id AS id, m.nickname, m.share_activities = 1 AND me.share_activities = 1 AS activities
          FROM room_members me
          JOIN room_members m ON m.room_id = me.room_id AND m.athlete_id <> me.athlete_id
          JOIN awards a ON a.athlete_id = m.athlete_id
         WHERE me.room_id = ? AND me.athlete_id = ? AND me.share_opt_in = 1 AND m.share_opt_in = 1 AND m.onboarded = 1
         ORDER BY a.earned_at, m.nickname`, roomId, athleteId),
    ]);
    const own = new Map(mine.map((a) => [a.id, a]));
    return AWARDS.map(({ id, from }) => ({
      id,
      earnedAt: own.has(id) ? new Date(own.get(id).earned_at).toISOString() : null,
      isNew: own.has(id) && own.get(id).seen_at === null,
      friends: others.filter((o) => o.id === id && (from === 'week' || o.activities === 1)).map((o) => o.nickname),
    }));
  }

  /** Marks these as looked at. Only the ones the app showed, so one earned meanwhile stays new. */
  async function markSeen(athleteId, ids, now = Date.now()) {
    const known = AWARDS.map((a) => a.id).filter((id) => Array.isArray(ids) && ids.includes(id));
    if (!known.length) return;
    await db.run(`UPDATE awards SET seen_at = ? WHERE athlete_id = ? AND seen_at IS NULL
                   AND award_id IN (${known.map(() => '?').join(', ')})`, now, athleteId, ...known);
  }

  return { check, unseen, list, markSeen };
}
