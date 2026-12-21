// Weekly totals and sport filters. See docs/04-backend-api.md#get-apileaderboardsportall.
import crypto from 'node:crypto';
import { sweatSql, activitySweat, tooFast } from './goal.js';
import { inWeekSql, localStartSql } from './week.js';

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

/** SQL for one athlete's run and walk distance, from an `activities` alias. Constants only. */
export function runWalkColumns(alias = 'act') {
  const list = (types) => types.map((t) => `'${t}'`).join(', ');
  return `COALESCE(SUM(CASE WHEN ${alias}.sport_type IN (${list(SPORT_GROUPS.run)}) THEN ${alias}.distance END), 0) AS runDistance,
          COALESCE(SUM(CASE WHEN ${alias}.sport_type IN (${list(SPORT_GROUPS.walk)}) THEN ${alias}.distance END), 0) AS walkDistance`;
}

/** SQL for an athlete's total Sweat (SWEAT.md), from an `activities` alias. */
export const sweatColumn = (alias = 'act') => `COALESCE(SUM(${sweatSql(alias)}), 0) AS sweat`;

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

/** The board for one room: everyone in it, with this week's totals. Null if the viewer isn't in it. */
export async function buildLeaderboard(db, { week, sport, viewerId, roomId }) {
  sport = normaliseSport(sport);
  const filter = sportFilter(sport, 'act.sport_type');

  const totals = await db.all(`
    SELECT a.id            AS athleteId,
           m.nickname      AS nickname,
           m.share_opt_in  AS shareOptIn,
           a.last_sync_at  AS lastSyncAt,
           m.target_streak AS streak,
           COALESCE(SUM(act.distance), 0)       AS distance,
           COALESCE(SUM(act.moving_time), 0)    AS movingTime,
           COUNT(act.id)                        AS activities,
           ${sweatColumn('act')},
           ${runWalkColumns('act')}
      FROM room_members m
      JOIN athletes a ON a.id = m.athlete_id
      LEFT JOIN activities act
        ON act.athlete_id = a.id
       AND ${inWeekSql(week)}
       AND ${filter.sql}
     WHERE m.room_id = ?
     GROUP BY a.id`, ...filter.params, roomId);

  const mine = totals.find((t) => t.athleteId === viewerId);
  if (!mine) return null;
  const sharing = mine.shareOptIn === 1;

  const toEntry = (t) => ({
    key: athleteKey(t.athleteId),
    nickname: t.nickname,
    isYou: t.athleteId === viewerId,
    distance: t.distance,
    movingTime: t.movingTime,
    sweat: t.sweat,
    activities: t.activities,
    runDistance: t.runDistance,
    walkDistance: t.walkDistance,
    streak: t.streak,
  });

  const { isYou, ...me } = toEntry(mine);
  const entries = sharing ? totals.filter((t) => t.shareOptIn === 1).map(toEntry) : [];

  const ownFilter = sportFilter(sport, 'sport_type');
  // From this week's Monday on: the ones already in next week on their own clock are only counted.
  const own = await db.all(`
    SELECT id, name, sport_type, ${localStartSql(week, 'activities')} AS local_start, distance, moving_time, elevation
      FROM activities
     WHERE athlete_id = ? AND ${localStartSql(week, 'activities')} >= ?
       AND ${ownFilter.sql}
     ORDER BY start_date DESC`, viewerId, week.start, ...ownFilter.params);
  const myActivities = own.filter((r) => r.local_start < week.end).map((r) => ({ ...activityOut(r), name: r.name }));

  return {
    week: { ...weekOut(week), closesAt: new Date(week.closesAt).toISOString() },
    sport,
    sharing,
    me,
    entries,
    myActivities,
    nextWeekActivities: own.length - myActivities.length,
    lastSyncAt: mine.lastSyncAt ? new Date(mine.lastSyncAt).toISOString() : null,
  };
}

/** A week as the API sends it: wall-clock times written as UTC, so the app formats them as UTC. */
export function weekOut(week) {
  return { start: new Date(week.start).toISOString(), end: new Date(week.end).toISOString(), timeZone: 'UTC' };
}

/** An activity row as the API sends it, without its title (only the owner sees that). */
function activityOut(r) {
  return {
    id: String(r.id),
    sportType: r.sport_type,
    startDate: new Date(r.local_start).toISOString(), // the clock where it started, written as UTC
    distance: r.distance,
    movingTime: r.moving_time,
    elevation: r.elevation,
    sweat: activitySweat({ distance: r.distance, movingTime: r.moving_time, elevation: r.elevation }),
    tooFast: tooFast({ distance: r.distance, movingTime: r.moving_time }), // over 25 km/h: no Sweat
    url: `https://www.strava.com/activities/${r.id}`,
  };
}

/** Sharing activities takes both opt-ins: totals (share_opt_in) and activities (share_activities). */
const sharesActivities = (r) => r.share_opt_in === 1 && r.share_activities === 1;

/**
 * One person's activities this week, for the People screen: { key, nickname, week, totals,
 * activities }, or { error, status }. Only when the viewer and that person both share their
 * activities. Stats only, never titles.
 */
export async function memberActivities(db, { viewerId, roomId, key, week }) {
  const people = await db.all(
    `SELECT athlete_id AS id, nickname, share_opt_in, share_activities, onboarded
       FROM room_members WHERE room_id = ?`, roomId);
  const viewer = people.find((p) => p.id === viewerId);
  if (!viewer) return { error: 'Not signed in', status: 401 };
  const person = people.find((p) => p.onboarded === 1 && athleteKey(p.id) === String(key));
  if (!person) return { error: "That person isn't in this room.", status: 404 };
  if (person.id !== viewerId && !sharesActivities(viewer)) {
    return { error: "Turn on “Show my activities to the group” in Settings to see other people's.", status: 403 };
  }
  if (!sharesActivities(person)) return { error: `${person.nickname} doesn't share their activities.`, status: 403 };

  const filter = sportFilter('all', 'sport_type');
  const activities = (await db.all(`
    SELECT id, sport_type, ${localStartSql(week, 'activities')} AS local_start, distance, moving_time, elevation
      FROM activities
     WHERE athlete_id = ? AND ${inWeekSql(week, 'activities')} AND ${filter.sql}
     ORDER BY start_date DESC`, person.id, ...filter.params)).map(activityOut);
  return {
    key: athleteKey(person.id),
    nickname: person.nickname,
    isYou: person.id === viewerId,
    week: weekOut(week),
    totals: {
      distance: activities.reduce((n, a) => n + a.distance, 0),
      movingTime: activities.reduce((n, a) => n + a.movingTime, 0),
      sweat: activities.reduce((n, a) => n + a.sweat, 0),
      activities: activities.length,
    },
    activities,
  };
}

/**
 * Everyone in the group, for the People screen. Shows names, whether they share and when they
 * joined: never totals. Streaks only when both the viewer and the member share (like the board).
 * People who haven't finished onboarding are left out, except the viewer.
 */
export async function listMembers(db, viewerId, roomId) {
  const rows = await db.all(`
    SELECT athlete_id AS id, nickname, share_opt_in AS sharing, share_opt_in, share_activities,
           joined_at AS createdAt, target_streak AS streak
      FROM room_members
     WHERE room_id = ? AND (onboarded = 1 OR athlete_id = ?)`, roomId, viewerId);
  const viewer = rows.find((r) => r.id === viewerId);
  if (!viewer) return null;
  const viewerSharing = viewer.sharing === 1;
  const viewerSharesActivities = sharesActivities(viewer);
  const members = rows.map((r) => ({
    key: athleteKey(r.id),
    nickname: r.nickname,
    isYou: r.id === viewerId,
    sharing: r.sharing === 1,
    joinedAt: new Date(r.createdAt).toISOString(),
    streak: r.id === viewerId || (viewerSharing && r.sharing === 1) ? r.streak : null,
    // Shares their activities, so a viewer who shares theirs can open the list.
    sharesActivities: (r.id === viewerId || viewerSharing) && sharesActivities(r),
  }));
  // You first, then people sharing, then the rest, each by name.
  members.sort((a, b) => (b.isYou - a.isYou) || (b.sharing - a.sharing) || a.nickname.localeCompare(b.nickname));
  return { sharing: viewerSharing, sharingActivities: viewerSharesActivities, members };
}
