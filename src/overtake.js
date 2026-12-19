// "Duy passed you": when an athlete's weekly distance goes up, tells everyone they just
// overtook, in each room where both of them share. Each person hears about the same
// overtaker at most once every few hours, whichever room it happened in.
import { formatKm } from './weekly.js';

export const OVERTAKE_QUIET_MS = 3 * 60 * 60 * 1000;

export function createOvertakes({ db, push, log = console }) {
  /** This week's distance for one athlete, or null if they share in no room (so nobody's told). */
  async function distanceBefore(athleteId, week) {
    if (!push.enabled) return null;
    const row = await db.one(
      `SELECT EXISTS (SELECT 1 FROM room_members WHERE athlete_id = ? AND share_opt_in = 1) AS sharing,
              (SELECT COALESCE(SUM(distance), 0) FROM activities
                WHERE athlete_id = ? AND start_date >= ? AND start_date < ?) AS distance`,
      athleteId, athleteId, week.start, week.end);
    return row?.sharing === 1 ? row.distance : null;
  }

  /** Call after the athlete's activities changed, with distanceBefore()'s result. */
  async function check(athleteId, before, week) {
    if (before === null || !push.enabled) return [];
    // Everyone sharing in the rooms where this athlete shares, with this week's distance.
    const rows = await db.all(
      `SELECT m.room_id AS roomId, r.name AS roomName, m.athlete_id AS id, m.nickname,
              COALESCE(SUM(act.distance), 0) AS distance
         FROM room_members m
         JOIN rooms r ON r.id = m.room_id
         LEFT JOIN activities act ON act.athlete_id = m.athlete_id AND act.start_date >= ? AND act.start_date < ?
        WHERE m.share_opt_in = 1
          AND m.room_id IN (SELECT room_id FROM room_members WHERE athlete_id = ? AND share_opt_in = 1)
        GROUP BY m.room_id, m.athlete_id`, week.start, week.end, athleteId);
    const mine = rows.filter((r) => r.id === athleteId);
    const myDistance = mine[0]?.distance ?? 0;
    if (!mine.length || myDistance <= before) return [];

    // Ahead of (or level with) them before, ahead of them now. One notice per person, from the
    // first room it happened in; it names the room when the app has more than one.
    const multiRoom = new Set(rows.map((r) => r.roomId)).size > 1;
    const passed = new Map();
    for (const r of rows) {
      if (r.id === athleteId || passed.has(r.id)) continue;
      if (r.distance > 0 && r.distance >= before && r.distance < myDistance) {
        passed.set(r.id, { ...r, me: mine.find((m) => m.roomId === r.roomId) });
      }
    }
    if (!passed.size) return [];

    const now = Date.now();
    const ids = [...passed.keys()];
    const recent = new Set((await db.all(
      `SELECT athlete_id FROM overtake_notices WHERE by_id = ? AND at > ?
          AND athlete_id IN (${ids.map(() => '?').join(', ')})`,
      athleteId, now - OVERTAKE_QUIET_MS, ...ids)).map((r) => r.athlete_id));
    const toTell = ids.filter((id) => !recent.has(id));
    if (!toTell.length) return [];

    const told = await push.notify(toTell, (id) => {
      const p = passed.get(id);
      return {
        title: `${p.me.nickname} passed you`,
        body: `${p.me.nickname}: ${formatKm(myDistance)} · You: ${formatKm(p.distance)} this week`
          + `${multiRoom ? ` in ${p.roomName}` : ''}. Your move.`,
        tag: 'overtake',
        url: '/',
      };
    }, { topic: 'overtake', ttl: 6 * 60 * 60 });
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
