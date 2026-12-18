// Closing the week: on Monday 00:00 (LEADERBOARD_TZ), before the purge deletes last week's
// activities, save everyone's totals for the "Last week" card, update target streaks, and
// send the recap notification. See docs/11-cloudflare-workers.md.
import { currentWeek, localParts } from './time.js';
import { athleteKey, sportFilter } from './leaderboard.js';
import { goalFromRow, goalHit, describeGoal, runWalkColumns } from './goal.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Last week's results stay this long after the week ends (Strava's data rules: keep it short). */
export const RECAP_KEEP_MS = 2 * DAY_MS;
const RECAP_WEEK_KEY = 'recap_week';
const ROWS_PER_INSERT = 9; // 11 columns × 9 = 99 bound parameters, under D1's 100
const SEASON_ROWS_PER_INSERT = 20; // 5 columns × 20 = 100

/** The calendar year (in the leaderboard's time zone) a week starts in, stored for grouping. */
export const seasonOf = (timeZone, weekStart) => localParts(timeZone, weekStart).year;

export const formatKm = (m) => `${(m / 1000).toFixed(1)} km`;
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;

/** Competition ranks by distance (1, 2, 2, 4), only for people with some distance. */
function rankByDistance(rows) {
  const sorted = [...rows].sort((a, b) => b.distance - a.distance);
  return sorted.map((r) => ({ ...r, rank: sorted.findIndex((s) => s.distance === r.distance) + 1 }));
}

export function createWeekly({ config, db, push, log = console }) {
  /**
   * Closes the week that just ended, once. Safe to call on every cron: it does nothing until
   * a new week starts, and two crons firing at once can't both close it.
   */
  async function closeWeekIfNeeded(now = Date.now()) {
    const { start } = currentWeek(config.timeZone, now);
    const last = await db.one('SELECT value FROM app_state WHERE key = ?', RECAP_WEEK_KEY);
    if (!last) {
      // First run ever: there's no finished week with data to recap yet.
      await db.run('INSERT OR IGNORE INTO app_state (key, value) VALUES (?, ?)', RECAP_WEEK_KEY, String(start));
      return null;
    }
    if (Number(last.value) >= start) return null;

    // Claim the close. Only one invocation gets changes = 1.
    const claim = await db.run(
      'UPDATE app_state SET value = ? WHERE key = ? AND CAST(value AS INTEGER) < ?', String(start), RECAP_WEEK_KEY, start);
    if (!claim.changes) return null;

    const prev = currentWeek(config.timeZone, start - 1);
    const filter = sportFilter('all', 'act.sport_type');
    const [totals, target] = await Promise.all([
      db.all(`
        SELECT a.id, a.nickname, a.share_opt_in AS shared, a.target_streak AS streak,
               COALESCE(SUM(act.distance), 0)    AS distance,
               COALESCE(SUM(act.moving_time), 0) AS movingTime,
               COUNT(act.id)                     AS activities,
               ${runWalkColumns('act')}
          FROM athletes a
          LEFT JOIN activities act ON act.athlete_id = a.id
           AND act.start_date >= ? AND act.start_date < ? AND ${filter.sql}
         WHERE a.created_at < ?
         GROUP BY a.id`, prev.start, prev.end, ...filter.params, prev.end),
      db.one("SELECT run_value, walk_value, total_value FROM targets WHERE status = 'active'"),
    ]);
    const goal = goalFromRow(target);
    const hit = (t) => (goal ? (goalHit(goal, t) ? 1 : 0) : null);
    const hitIds = totals.filter((t) => hit(t) === 1).map((t) => t.id);

    const statements = [db.stmt('DELETE FROM weekly_results WHERE week_start <= ?', prev.start)];
    for (let i = 0; i < totals.length; i += ROWS_PER_INSERT) {
      const chunk = totals.slice(i, i + ROWS_PER_INSERT);
      statements.push(db.stmt(
        `INSERT INTO weekly_results (week_start, athlete_id, shared, distance, moving_time, activities,
                                     target_metric, target_run, target_walk, target_total, hit)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        ...chunk.flatMap((t) => [prev.start, t.id, t.shared, t.distance, t.movingTime, t.activities,
          goal ? 'distance' : null, goal?.run ?? null, goal?.walk ?? null, goal?.total ?? null, hit(t)])));
    }
    // Streaks only move in weeks that had a target: +1 if you hit it, back to 0 if not.
    if (goal && totals.length) {
      statements.push(hitIds.length
        ? db.stmt(`UPDATE athletes SET target_streak = CASE WHEN id IN (${hitIds.map(() => '?').join(', ')})
                     THEN target_streak + 1 ELSE 0 END WHERE created_at < ?`, ...hitIds, prev.end)
        : db.stmt('UPDATE athletes SET target_streak = 0 WHERE created_at < ?', prev.end));
    }
    // Winners history: one row for everyone who shared, with whether they won and hit the target.
    const shared = rankByDistance(totals.filter((t) => t.shared === 1));
    const won = new Set(shared[0]?.distance > 0 ? shared.filter((r) => r.rank === 1).map((r) => r.id) : []);
    const season = seasonOf(config.timeZone, prev.start);
    for (let i = 0; i < shared.length; i += SEASON_ROWS_PER_INSERT) {
      const chunk = shared.slice(i, i + SEASON_ROWS_PER_INSERT);
      statements.push(db.stmt(
        `INSERT OR IGNORE INTO season_weeks (week_start, season, athlete_id, won, hit)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?)').join(', ')}`,
        ...chunk.flatMap((t) => [prev.start, season, t.id, won.has(t.id) ? 1 : 0, hit(t)])));
    }
    await db.batch(statements);

    const results = totals.map((t) => ({
      ...t,
      hit: hit(t),
      streak: goal ? (hit(t) ? t.streak + 1 : 0) : t.streak,
    }));
    log.info(`Closed the week of ${new Date(prev.start).toISOString().slice(0, 10)}: ${results.length} athletes`);
    await sendRecap(results, goal).catch((err) => log.error(`Recap notifications failed: ${err.message}`));
    return { weekStart: prev.start, results, target: goal };
  }

  /** One notification each, written for them. */
  async function sendRecap(results, target) {
    const shared = rankByDistance(results.filter((r) => r.shared === 1));
    const top = shared[0]?.distance > 0 ? shared.filter((r) => r.rank === 1) : [];
    const reached = shared.filter((r) => r.hit === 1).length;
    const byId = new Map(results.map((r) => [r.id, r]));
    const rankOf = new Map(shared.map((r) => [r.id, r.rank]));

    await push.notify(results.map((r) => r.id), (id) => {
      const me = byId.get(id);
      const parts = [];
      if (me.shared === 1 && shared.length > 1) {
        if (top.length === 1 && top[0].id === id) parts.push(`You won with ${formatKm(me.distance)}!`);
        else if (top.length) {
          const names = top.map((r) => (r.id === id ? 'you' : r.nickname)).join(' and ');
          parts.push(`${names[0].toUpperCase()}${names.slice(1)} won with ${formatKm(top[0].distance)}.`);
          parts.push(`You: ${ordinal(rankOf.get(id))}, ${formatKm(me.distance)}.`);
        } else parts.push('Nobody ran or walked. Fresh start today!');
        if (target) parts.push(`${reached} of ${shared.length} hit ${describeGoal(target)}.`);
      } else {
        parts.push(`You did ${formatKm(me.distance)}.`);
        if (target) parts.push(me.hit ? 'Target hit!' : `The target was ${describeGoal(target)}.`);
      }
      if (me.streak >= 2) parts.push(`${me.streak}-week streak.`);
      return { title: 'Last week', body: parts.join(' '), tag: 'recap', url: '/' };
    }, { topic: 'recap', ttl: 2 * 24 * 60 * 60 });
  }

  /** The "Last week" card for one viewer, or null when there's nothing to show. */
  async function recapFor(viewerId, viewerSharing) {
    const rows = await db.all(
      `SELECT r.*, a.nickname, a.share_opt_in AS sharing_now
         FROM weekly_results r JOIN athletes a ON a.id = r.athlete_id
        WHERE r.week_start = (SELECT MAX(week_start) FROM weekly_results)`);
    if (!rows.length) return null;
    const weekStart = rows[0].week_start;
    const week = currentWeek(config.timeZone, weekStart);
    const r0 = rows[0];
    const target = r0.target_run !== null || r0.target_walk !== null || r0.target_total !== null
      ? { run: r0.target_run || 0, walk: r0.target_walk || 0, total: r0.target_total || 0 } : null;
    // Others appear only if they shared then and still share now.
    const shared = rankByDistance(rows.filter((r) => r.shared === 1 && r.sharing_now === 1));
    const mine = rows.find((r) => r.athlete_id === viewerId);
    const myRank = shared.find((r) => r.athlete_id === viewerId)?.rank ?? null;
    const top = shared[0]?.distance > 0 ? shared.filter((r) => r.rank === 1) : [];

    return {
      week: { start: new Date(week.start).toISOString(), end: new Date(week.end).toISOString() },
      target,
      members: viewerSharing ? shared.length : null,
      reached: viewerSharing && target ? shared.filter((r) => r.hit === 1).length : null,
      winners: viewerSharing ? top.map((r) => ({
        key: athleteKey(r.athlete_id),
        nickname: r.nickname,
        isYou: r.athlete_id === viewerId,
        distance: r.distance,
      })) : [],
      you: mine ? {
        distance: mine.distance,
        movingTime: mine.moving_time,
        activities: mine.activities,
        rank: viewerSharing ? myRank : null,
        hit: mine.hit === null ? null : mine.hit === 1,
      } : null,
    };
  }

  /**
   * The Winners screen: every closed week with its winner(s) and how many hit the target, plus an
   * all-time tally of wins. For people who share; only people sharing now are named.
   */
  async function historyFor(viewerId, viewerSharing) {
    if (!viewerSharing) return { sharing: false, weeks: [], tally: [] };
    const rows = await db.all(`
      SELECT s.week_start AS weekStart, s.athlete_id AS id, s.won, s.hit,
             a.nickname, a.share_opt_in AS sharingNow
        FROM season_weeks s JOIN athletes a ON a.id = s.athlete_id
       ORDER BY s.week_start DESC`);

    const person = (r) => ({ key: athleteKey(r.id), nickname: r.nickname, isYou: r.id === viewerId });
    const byWeek = new Map();
    const tally = new Map();
    for (const r of rows) {
      if (!byWeek.has(r.weekStart)) byWeek.set(r.weekStart, []);
      byWeek.get(r.weekStart).push(r);
      if (r.sharingNow !== 1 && r.id !== viewerId) continue;
      const t = tally.get(r.id) ?? { ...person(r), wins: 0, hits: 0, weeks: 0 };
      t.wins += r.won;
      t.hits += r.hit === 1 ? 1 : 0;
      t.weeks += 1;
      tally.set(r.id, t);
    }

    const weeks = [...byWeek].map(([weekStart, list]) => {
      const week = currentWeek(config.timeZone, weekStart);
      const hadTarget = list.some((r) => r.hit !== null);
      const me = list.find((r) => r.id === viewerId);
      return {
        start: new Date(week.start).toISOString(),
        end: new Date(week.end).toISOString(),
        winners: list.filter((r) => r.won === 1 && (r.sharingNow === 1 || r.id === viewerId)).map(person),
        hadWinner: list.some((r) => r.won === 1),
        members: list.length,
        reached: hadTarget ? list.filter((r) => r.hit === 1).length : null,
        you: me ? { won: me.won === 1, hit: me.hit === null ? null : me.hit === 1 } : null,
      };
    });

    const sorted = [...tally.values()].sort((a, b) => (b.wins - a.wins) || (b.hits - a.hits) || a.nickname.localeCompare(b.nickname));
    let rank = 0;
    return {
      sharing: true,
      weeks,
      tally: sorted.map((t, i) => {
        if (i === 0 || t.wins !== sorted[i - 1].wins || t.hits !== sorted[i - 1].hits) rank = i + 1;
        return { ...t, rank };
      }),
    };
  }

  return { closeWeekIfNeeded, recapFor, historyFor };
}
