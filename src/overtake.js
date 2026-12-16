// "Duy passed you": when an athlete's weekly distance goes up, tells everyone they just
// overtook. Only people who share take part, and each person hears about the same
// overtaker at most once every few hours.
import { formatKm } from './weekly.js';

export const OVERTAKE_QUIET_MS = 3 * 60 * 60 * 1000;

export function createOvertakes({ db, push, log = console }) {
  /** This week's distance for one athlete, or null if they don't share (so nobody's told). */
  async function distanceBefore(athleteId, week) {
    if (!push.enabled) return null;
    const row = await db.one(
      `SELECT a.share_opt_in AS sharing, COALESCE(SUM(act.distance), 0) AS distance
         FROM athletes a
         LEFT JOIN activities act ON act.athlete_id = a.id AND act.start_date >= ? AND act.start_date < ?
        WHERE a.id = ? GROUP BY a.id`, week.start, week.end, athleteId);
    return row?.sharing === 1 ? row.distance : null;
  }

  /** Call after the athlete's activities changed, with distanceBefore()'s result. */
  async function check(athleteId, before, week) {
    if (before === null || !push.enabled) return [];
    const rows = await db.all(
      `SELECT a.id, a.nickname, COALESCE(SUM(act.distance), 0) AS distance
         FROM athletes a
         LEFT JOIN activities act ON act.athlete_id = a.id AND act.start_date >= ? AND act.start_date < ?
        WHERE a.share_opt_in = 1 GROUP BY a.id`, week.start, week.end);
    const me = rows.find((r) => r.id === athleteId);
    if (!me || me.distance <= before) return [];
    // Ahead of (or level with) them before, ahead of them now.
    let passed = rows.filter((r) => r.id !== athleteId && r.distance > 0 && r.distance >= before && r.distance < me.distance);
    if (!passed.length) return [];

    const now = Date.now();
    const recent = new Set((await db.all(
      `SELECT athlete_id FROM overtake_notices WHERE by_id = ? AND at > ?
          AND athlete_id IN (${passed.map(() => '?').join(', ')})`,
      athleteId, now - OVERTAKE_QUIET_MS, ...passed.map((r) => r.id))).map((r) => r.athlete_id));
    passed = passed.filter((r) => !recent.has(r.id));
    if (!passed.length) return [];

    const byId = new Map(passed.map((r) => [r.id, r]));
    const told = await push.notify(passed.map((r) => r.id), (id) => ({
      title: `${me.nickname} passed you`,
      body: `${me.nickname}: ${formatKm(me.distance)} · You: ${formatKm(byId.get(id).distance)} this week. Your move.`,
      tag: 'overtake',
      url: '/',
    }), { topic: 'overtake', ttl: 6 * 60 * 60 });
    if (told.length) {
      await db.run(
        `INSERT INTO overtake_notices (athlete_id, by_id, at) VALUES ${told.map(() => '(?, ?, ?)').join(', ')}
         ON CONFLICT(athlete_id, by_id) DO UPDATE SET at = excluded.at`,
        ...told.flatMap((id) => [id, athleteId, now]));
      log.info(`Overtake: told ${told.length} people`);
    }
    return told;
  }

  return { distanceBefore, check };
}
