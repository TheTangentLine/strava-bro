// The week. Everyone gets Monday 00:00 to Sunday 24:00 on their own clock: an activity counts in
// the week it was where it started. The week closes, for everyone at once, when Sunday is over
// for the person furthest behind (the smallest GMT+x), judged by each one's latest activity.
//
// Weeks are kept as wall-clock times written as if they were UTC ("Monday 00:00Z"), so one
// number means the same week whichever zone you're in.
import { localWeek, offsetMs } from './time.js';

/** The furthest ahead any clock is (GMT+14), so nobody's Monday is missed when asking Strava. */
export const FURTHEST_AHEAD_MS = 14 * 60 * 60 * 1000;
/** app_state key: the week that's open, once the one before it has been closed. */
export const OPEN_WEEK_KEY = 'recap_week';

/** SQL for when an activity started, on the clock where it started. */
export function localStartSql(week, alias = 'act') {
  return `(${alias}.start_date + COALESCE(${alias}.utc_offset, ${Number(week.home ?? 0)}) * 1000)`;
}

/** SQL for "this activity is in that week". The numbers are the app's own, never anyone's input. */
export function inWeekSql(week, alias = 'act') {
  const local = localStartSql(week, alias);
  return `(${local} >= ${Number(week.start)} AND ${local} < ${Number(week.end)})`;
}

export function createWeeks({ config, db }) {
  /**
   * The open week: { start, end } as wall-clock times, `home` (the offset for activities and
   * people Strava gives none for, from LEADERBOARD_TZ), `last` (the offset furthest behind),
   * `closesAt` (the instant it closes) and `open` (what app_state has, or null).
   */
  async function current(now = Date.now()) {
    const row = await db.one(`
      SELECT (SELECT MIN(utc_offset) FROM athletes WHERE id IN (SELECT athlete_id FROM room_members)) AS last,
             (SELECT CAST(value AS INTEGER) FROM app_state WHERE key = ?) AS open`, OPEN_WEEK_KEY);
    const home = offsetMs(config.timeZone, now) / 1000;
    const last = row.last ?? home;
    const byClock = localWeek(now + last * 1000);
    // Never back to a closed week, when someone turns up further behind just after it closed.
    const week = row.open > byClock.start ? localWeek(row.open) : byClock;
    return { ...week, home, last, closesAt: week.end - last * 1000, open: row.open };
  }

  return { current };
}
