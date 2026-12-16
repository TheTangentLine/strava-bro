// Weekly totals and sport filters. See docs/04-backend-api.md#get-apileaderboardsportall.
import crypto from 'node:crypto';

// Only runs and walks count. Other sport types are never stored (see sync.js).
export const SPORT_GROUPS = {
  run: ['Run', 'TrailRun', 'VirtualRun'],
  walk: ['Walk', 'Hike'],
};
export const TRACKED_TYPES = Object.values(SPORT_GROUPS).flat();
export const SPORTS = ['all', 'run', 'walk'];

export function normaliseSport(sport) {
  return SPORTS.includes(sport) ? sport : 'all';
}

export const isTracked = (sportType) => TRACKED_TYPES.includes(sportType);

/**
 * SQL to filter on `column`: { sql, params } where sql looks like "col IN (?, ?)".
 * `all` (and unknown values) means every run and walk.
 */
export function sportFilter(sport, column = 'sport_type') {
  const types = SPORT_GROUPS[sport] ?? TRACKED_TYPES;
  return { sql: `${column} IN (${types.map(() => '?').join(', ')})`, params: types };
}

/** A stable public id for an athlete that isn't their Strava id. */
export function athleteKey(id) {
  return crypto.createHash('sha256').update(`athlete:${id}`).digest('hex').slice(0, 12);
}

export async function buildLeaderboard(db, { week, sport, viewerId, timeZone }) {
  sport = normaliseSport(sport);
  const filter = sportFilter(sport, 'act.sport_type');

  const totals = await db.all(`
    SELECT a.id            AS athleteId,
           a.nickname      AS nickname,
           a.share_opt_in  AS shareOptIn,
           a.last_sync_at  AS lastSyncAt,
           a.target_streak AS streak,
           COALESCE(SUM(act.distance), 0)       AS distance,
           COALESCE(SUM(act.moving_time), 0)    AS movingTime,
           COUNT(act.id)                        AS activities
      FROM athletes a
      LEFT JOIN activities act
        ON act.athlete_id = a.id
       AND act.start_date >= ?
       AND act.start_date <  ?
       AND ${filter.sql}
     GROUP BY a.id`, week.start, week.end, ...filter.params);

  const mine = totals.find((t) => t.athleteId === viewerId);
  if (!mine) return null;
  const sharing = mine.shareOptIn === 1;

  const toEntry = (t) => ({
    key: athleteKey(t.athleteId),
    nickname: t.nickname,
    isYou: t.athleteId === viewerId,
    distance: t.distance,
    movingTime: t.movingTime,
    activities: t.activities,
    streak: t.streak,
  });

  const { isYou, ...me } = toEntry(mine);
  const entries = sharing ? totals.filter((t) => t.shareOptIn === 1).map(toEntry) : [];

  const ownFilter = sportFilter(sport, 'sport_type');
  const myActivities = (await db.all(`
    SELECT id, name, sport_type, start_date, distance, moving_time
      FROM activities
     WHERE athlete_id = ? AND start_date >= ? AND start_date < ?
       AND ${ownFilter.sql}
     ORDER BY start_date DESC`, viewerId, week.start, week.end, ...ownFilter.params))
    .map((r) => ({
      id: String(r.id),
      name: r.name,
      sportType: r.sport_type,
      startDate: new Date(r.start_date).toISOString(),
      distance: r.distance,
      movingTime: r.moving_time,
      url: `https://www.strava.com/activities/${r.id}`,
    }));

  return {
    week: {
      start: new Date(week.start).toISOString(),
      end: new Date(week.end).toISOString(),
      timeZone,
    },
    sport,
    sharing,
    me,
    entries,
    myActivities,
    lastSyncAt: mine.lastSyncAt ? new Date(mine.lastSyncAt).toISOString() : null,
  };
}
