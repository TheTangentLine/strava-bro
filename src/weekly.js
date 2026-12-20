// Closing the week: on Monday 00:00 (LEADERBOARD_TZ), before the purge deletes last week's
// activities, save everyone's totals for the "Last week" card, update target streaks, and
// send the recap notification. See docs/11-cloudflare-workers.md.
import { currentWeek, localParts, offsetMs, weekendStart } from './time.js';
import { athleteKey, sportFilter, sweatColumn } from './leaderboard.js';
import { AWARD_SWEAT, awardStatements, awardsFromWeek, awardsFromWin, bareWeek, goodWeek } from './awards.js';
import { goalFromRow, goalHit, describeGoal, formatSweat, sweatSql } from './goal.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Last week's results stay this long after the week ends (Strava's data rules: keep it short). */
export const RECAP_KEEP_MS = 2 * DAY_MS;
const RECAP_WEEK_KEY = 'recap_week';
const ROWS_PER_INSERT = 10; // 10 columns × 10 = 100 bound parameters, D1's limit
const SEASON_ROWS_PER_INSERT = 16; // 6 columns × 16 = 96, under D1's 100

/** The calendar year (in the leaderboard's time zone) a week starts in, stored for grouping. */
export const seasonOf = (timeZone, weekStart) => localParts(timeZone, weekStart).year;

export const formatKm = (m) => `${(m / 1000).toFixed(1)} km`;
const ordinal = (n) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th'}`;

/** Competition ranks by Sweat (1, 2, 2, 4). The most Sweat wins the week. */
function rankBySweat(rows) {
  const sorted = [...rows].sort((a, b) => b.sweat - a.sweat);
  return sorted.map((r) => ({ ...r, rank: sorted.findIndex((s) => s.sweat === r.sweat) + 1 }));
}

export function createWeekly({ config, db, push, log = console }) {
  /**
   * Closes the week that just ended, once. Safe to call on every cron: it does nothing until
   * a new week starts, and two runs at once can't both close it.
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

    // Every room at once: one row per room and member who joined before the week ended.
    const prev = currentWeek(config.timeZone, start - 1);
    const filter = sportFilter('all', 'act.sport_type');
    const weekBefore = currentWeek(config.timeZone, prev.start - 1);
    const twoBefore = currentWeek(config.timeZone, weekBefore.start - 1);
    // Saturday 00:00 on each runner's own clock (the board's, if an activity doesn't say).
    const saturday = weekendStart(config.timeZone, prev);
    const boardOffset = offsetMs(config.timeZone, saturday);
    const [totals, targets, rooms, earlier] = await Promise.all([
      db.all(`
        SELECT m.room_id AS roomId, a.id, m.nickname, m.share_opt_in AS shared, m.target_streak AS streak,
               a.sweat_streak AS sweatStreak, a.sweat_misses AS sweatMisses, a.bare_streak AS bareStreak,
               COALESCE(SUM(CASE WHEN act.start_date + COALESCE(act.utc_offset * 1000, ?) >= ? THEN ${sweatSql('act')} END), 0) AS weekendSweat,
               COALESCE(SUM(act.distance), 0)    AS distance,
               COALESCE(SUM(act.moving_time), 0) AS movingTime,
               COUNT(act.id)                     AS activities,
               ${sweatColumn('act')}
          FROM room_members m
          JOIN athletes a ON a.id = m.athlete_id
          LEFT JOIN activities act ON act.athlete_id = a.id
           AND act.start_date >= ? AND act.start_date < ? AND ${filter.sql}
         WHERE m.joined_at < ?
         GROUP BY m.room_id, a.id`, boardOffset, saturday + boardOffset, prev.start, prev.end, ...filter.params, prev.end),
      db.all("SELECT room_id, sweat_value FROM targets WHERE status = 'active'"),
      db.all('SELECT id, name FROM rooms'),
      db.all('SELECT room_id, week_start, athlete_id, won FROM season_weeks WHERE week_start IN (?, ?)', weekBefore.start, twoBefore.start),
    ]);
    const goals = new Map(targets.map((t) => [t.room_id, goalFromRow(t)]));
    const roomNames = new Map(rooms.map((r) => [r.id, r.name]));
    const goalOf = (t) => goals.get(t.roomId) ?? null;
    const hit = (t) => (goalOf(t) ? (goalHit(goalOf(t), t) ? 1 : 0) : null);

    const statements = [db.stmt('DELETE FROM weekly_results WHERE week_start <= ?', prev.start)];
    for (let i = 0; i < totals.length; i += ROWS_PER_INSERT) {
      const chunk = totals.slice(i, i + ROWS_PER_INSERT);
      statements.push(db.stmt(
        `INSERT INTO weekly_results (week_start, room_id, athlete_id, shared, distance, moving_time, activities, sweat,
                                     target_sweat, hit)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ')}`,
        ...chunk.flatMap((t) => [prev.start, t.roomId, t.id, t.shared, t.distance, t.movingTime, t.activities, t.sweat,
          goalOf(t)?.sweat ?? null, hit(t)])));
    }

    const byRoom = new Map();
    for (const t of totals) {
      if (!byRoom.has(t.roomId)) byRoom.set(t.roomId, []);
      byRoom.get(t.roomId).push(t);
    }
    const season = seasonOf(config.timeZone, prev.start);
    const won = new Set(); // "room:athlete"
    const seasonRows = [];
    const earned = []; // [athleteId, awardId]
    for (const [roomId, list] of byRoom) {
      // Streaks only move in rooms that had a target: +1 if you hit it, back to 0 if not.
      if (goals.get(roomId)) {
        const hitIds = list.filter((t) => hit(t) === 1).map((t) => t.id);
        statements.push(hitIds.length
          ? db.stmt(`UPDATE room_members SET target_streak = CASE WHEN athlete_id IN (${hitIds.map(() => '?').join(', ')})
                       THEN target_streak + 1 ELSE 0 END WHERE room_id = ? AND joined_at < ?`, ...hitIds, roomId, prev.end)
          : db.stmt('UPDATE room_members SET target_streak = 0 WHERE room_id = ? AND joined_at < ?', roomId, prev.end));
      }
      // Winners history: one row for everyone who shared, with whether they won and hit the target.
      const shared = rankBySweat(list.filter((t) => t.shared === 1));
      if (shared[0]?.sweat > 0) for (const r of shared) if (r.rank === 1) won.add(`${roomId}:${r.id}`);
      seasonRows.push(...shared);
      const past = [weekBefore.start, twoBefore.start].map((s) => earlier.filter((r) => r.room_id === roomId && r.week_start === s));
      earned.push(...awardsFromWin(shared, past.map((rows) => (
        { size: rows.length, winners: new Set(rows.filter((r) => r.won === 1).map((r) => r.athlete_id)) }))));
    }
    for (let i = 0; i < seasonRows.length; i += SEASON_ROWS_PER_INSERT) {
      const chunk = seasonRows.slice(i, i + SEASON_ROWS_PER_INSERT);
      statements.push(db.stmt(
        `INSERT OR IGNORE INTO season_weeks (week_start, season, room_id, athlete_id, won, hit)
         VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?)').join(', ')}`,
        ...chunk.flatMap((t) => [prev.start, season, t.roomId, t.id, won.has(`${t.roomId}:${t.id}`) ? 1 : 0, hit(t)])));
    }
    // Awards and their streaks are per account: once each, however many rooms they're in.
    const people = [...new Map(totals.map((t) => [t.id, t])).values()];
    for (const p of people) {
      const theirs = totals.filter((t) => t.id === p.id).map((t) => goalOf(t)?.sweat).filter((t) => t >= AWARD_SWEAT);
      const before = {
        streak: p.sweatStreak, misses: p.sweatMisses, bare: p.bareStreak, weekend: p.weekendSweat,
        target: theirs.length ? Math.min(...theirs) : null,
      };
      earned.push(...awardsFromWeek(p.sweat, before).map((id) => [p.id, id]));
    }
    const good = people.filter((p) => goodWeek(p.sweat)).map((p) => p.id);
    const bare = people.filter((p) => bareWeek(p.sweat)).map((p) => p.id);
    const among = (ids) => (ids.length ? `id IN (${ids.map(() => '?').join(', ')})` : '0');
    statements.push(
      db.stmt(`UPDATE athletes SET sweat_streak = CASE WHEN ${among(good)} THEN sweat_streak + 1 ELSE 0 END
                WHERE id IN (SELECT athlete_id FROM room_members WHERE joined_at < ?)`, ...good, prev.end),
      db.stmt(`UPDATE athletes SET sweat_misses = CASE WHEN sweat_streak > 0 THEN 0 ELSE sweat_misses + 1 END
                WHERE id IN (SELECT athlete_id FROM room_members WHERE joined_at < ?)`, prev.end),
      db.stmt(`UPDATE athletes SET bare_streak = CASE WHEN ${among(bare)} THEN bare_streak + 1 ELSE 0 END
                WHERE id IN (SELECT athlete_id FROM room_members WHERE joined_at < ?)`, ...bare, prev.end),
      ...awardStatements(db, earned, now),
    );
    await db.batch(statements);

    const results = totals.map((t) => ({
      ...t,
      roomName: roomNames.get(t.roomId) ?? '',
      target: goalOf(t),
      hit: hit(t),
      streak: goalOf(t) ? (hit(t) ? t.streak + 1 : 0) : t.streak,
    }));
    log.info(`Closed the week of ${new Date(prev.start).toISOString().slice(0, 10)}: ${results.length} memberships in ${byRoom.size} rooms`);
    await sendRecap(results).catch((err) => log.error(`Recap notifications failed: ${err.message}`));
    return { weekStart: prev.start, results };
  }

  /** What last week was like for one person in one room, as a sentence or two. */
  function recapLine(me, roomResults) {
    const shared = rankBySweat(roomResults.filter((r) => r.shared === 1));
    const top = shared[0]?.sweat > 0 ? shared.filter((r) => r.rank === 1) : [];
    const reached = shared.filter((r) => r.hit === 1).length;
    const rank = shared.find((r) => r.id === me.id)?.rank;
    const parts = [];
    if (me.shared === 1 && shared.length > 1) {
      if (top.length === 1 && top[0].id === me.id) parts.push(`You won with ${formatSweat(me.sweat)}!`);
      else if (top.length) {
        const names = top.map((r) => (r.id === me.id ? 'you' : r.nickname)).join(' and ');
        parts.push(`${names[0].toUpperCase()}${names.slice(1)} won with ${formatSweat(top[0].sweat)}.`);
        parts.push(`You: ${ordinal(rank)}, ${formatSweat(me.sweat)}.`);
      } else parts.push('Nobody ran or walked. Fresh start today!');
      if (me.target) parts.push(`${reached} of ${shared.length} hit ${describeGoal(me.target)}${me.hit ? ', you too' : ''}.`);
    } else {
      parts.push(`You did ${formatKm(me.distance)}, ${formatSweat(me.sweat)}.`);
      if (me.target) parts.push(me.hit ? 'Target hit!' : `The target was ${describeGoal(me.target)}.`);
    }
    if (me.streak >= 2) parts.push(`${me.streak}-week streak.`);
    return parts.join(' ');
  }

  /**
   * One notification each, written for them. Someone in several rooms gets one notification
   * with a line per room ("Run club: …"), which keeps sends within the push limit.
   */
  async function sendRecap(results) {
    const byRoom = new Map();
    const byAthlete = new Map();
    for (const r of results) {
      if (!byRoom.has(r.roomId)) byRoom.set(r.roomId, []);
      byRoom.get(r.roomId).push(r);
      if (!byAthlete.has(r.id)) byAthlete.set(r.id, []);
      byAthlete.get(r.id).push(r);
    }
    await push.notify([...byAthlete.keys()], (id) => {
      const mine = byAthlete.get(id);
      const body = mine.length === 1
        ? recapLine(mine[0], byRoom.get(mine[0].roomId))
        : mine.map((me) => `${me.roomName}: ${recapLine(me, byRoom.get(me.roomId))}`).join('\n');
      return { title: 'Last week', body, tag: 'recap', url: '/' };
    }, { topic: 'recap', ttl: 2 * 24 * 60 * 60 });
  }

  /** The "Last week" card for one viewer, or null when there's nothing to show. */
  async function recapFor(viewerId, roomId, viewerSharing) {
    const rows = await db.all(
      `SELECT r.*, m.nickname, m.share_opt_in AS sharing_now
         FROM weekly_results r JOIN room_members m ON m.athlete_id = r.athlete_id AND m.room_id = r.room_id
        WHERE r.room_id = ? AND r.week_start = (SELECT MAX(week_start) FROM weekly_results WHERE room_id = ?)`,
      roomId, roomId);
    if (!rows.length) return null;
    const weekStart = rows[0].week_start;
    const week = currentWeek(config.timeZone, weekStart);
    const r0 = rows[0];
    const target = r0.target_sweat > 0 ? { sweat: r0.target_sweat } : null;
    // Others appear only if they shared then and still share now.
    const shared = rankBySweat(rows.filter((r) => r.shared === 1 && r.sharing_now === 1));
    const mine = rows.find((r) => r.athlete_id === viewerId);
    const myRank = shared.find((r) => r.athlete_id === viewerId)?.rank ?? null;
    const top = shared[0]?.sweat > 0 ? shared.filter((r) => r.rank === 1) : [];

    return {
      week: { start: new Date(week.start).toISOString(), end: new Date(week.end).toISOString() },
      target,
      members: viewerSharing ? shared.length : null,
      reached: viewerSharing && target ? shared.filter((r) => r.hit === 1).length : null,
      winners: viewerSharing ? top.map((r) => ({
        key: athleteKey(r.athlete_id),
        nickname: r.nickname,
        isYou: r.athlete_id === viewerId,
        sweat: r.sweat,
        distance: r.distance,
      })) : [],
      you: mine ? {
        distance: mine.distance,
        movingTime: mine.moving_time,
        sweat: mine.sweat,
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
  async function historyFor(viewerId, roomId, viewerSharing) {
    if (!viewerSharing) return { sharing: false, weeks: [], tally: [] };
    const rows = await db.all(`
      SELECT s.week_start AS weekStart, s.athlete_id AS id, s.won, s.hit,
             m.nickname, m.share_opt_in AS sharingNow
        FROM season_weeks s JOIN room_members m ON m.athlete_id = s.athlete_id AND m.room_id = s.room_id
       WHERE s.room_id = ?
       ORDER BY s.week_start DESC`, roomId);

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
