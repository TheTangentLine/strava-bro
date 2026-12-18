// Weekly totals and sport filters. See docs/04-backend-api.md#get-apileaderboardsportall.
import crypto from 'node:crypto';
import { runWalkColumns } from './goal.js';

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
           COUNT(act.id)                        AS activities,
           ${runWalkColumns('act')}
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
    runDistance: t.runDistance,
    walkDistance: t.walkDistance,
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

/**
 * Everyone in the group, for the People screen. Shows names, whether they share and when they
 * joined: never totals. Streaks only when both the viewer and the member share (like the board).
 * People who haven't finished onboarding are left out, except the viewer.
 */
export async function listMembers(db, viewerId) {
  const rows = await db.all(`
    SELECT id, nickname, share_opt_in AS sharing, created_at AS createdAt, target_streak AS streak
      FROM athletes
     WHERE onboarded = 1 OR id = ?`, viewerId);
  const viewer = rows.find((r) => r.id === viewerId);
  if (!viewer) return null;
  const viewerSharing = viewer.sharing === 1;
  const members = rows.map((r) => ({
    key: athleteKey(r.id),
    nickname: r.nickname,
    isYou: r.id === viewerId,
    sharing: r.sharing === 1,
    joinedAt: new Date(r.createdAt).toISOString(),
    streak: r.id === viewerId || (viewerSharing && r.sharing === 1) ? r.streak : null,
  }));
  // You first, then people sharing, then the rest, each by name.
  members.sort((a, b) => (b.isYou - a.isYou) || (b.sharing - a.sharing) || a.nickname.localeCompare(b.nickname));
  return { sharing: viewerSharing, members };
}
