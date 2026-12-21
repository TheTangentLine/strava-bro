// Full syncs, webhook events, purge and catch-up. See docs/02-flows.md.
import { isTracked } from './leaderboard.js';
import { countryOf } from './countries.js';
import { FURTHEST_AHEAD_MS, localStartSql } from './week.js';
import { RECAP_KEEP_MS } from './weekly.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const PENDING_TTL_MS = 15 * 60 * 1000;
export const SESSION_IDLE_MS = 180 * DAY_MS;
export const CACHE_LIMIT_MS = 7 * DAY_MS;
export const INVITE_WINDOW_MS = 60 * 60 * 1000;

/** Subrequests one athlete's catch-up can use: token read, refresh (3), list, check, batch (3), awards (3). */
export const CALLS_PER_SYNC = 12;

/** Seconds from UTC where it started: Strava writes the local time as if it were UTC. Or null. */
function utcOffset(a, startDate) {
  const seconds = Math.round((Date.parse(a.start_date_local) - startDate) / 1000);
  return Math.abs(seconds) <= 14 * 3600 ? seconds : null; // NaN is null too
}

/** Maps a Strava activity to a row, or null if it must not be stored (private, or not a run or walk). */
export function toActivityRow(a, athleteId, now = Date.now()) {
  if (!a || a.private === true || a.visibility === 'only_me') return null;
  const sportType = String(a.sport_type || a.type || '');
  if (!isTracked(sportType)) return null;
  const startDate = Date.parse(a.start_date);
  const id = Number(a.id);
  if (!Number.isFinite(startDate) || !Number.isSafeInteger(id)) return null;
  return {
    id,
    athleteId,
    name: String(a.name ?? '').slice(0, 200),
    sportType,
    startDate,
    distance: Number(a.distance) || 0,
    movingTime: Math.round(Number(a.moving_time) || 0),
    elevation: Math.max(0, Number(a.total_elevation_gain) || 0),
    country: countryOf(a.timezone),
    utcOffset: utcOffset(a, startDate),
    together: Number(a.athlete_count) > 1 ? 1 : 0,
    fetchedAt: now,
  };
}

// D1 allows 100 bound parameters per statement: 8 rows × 12 columns = 96.
const ROWS_PER_INSERT = 8;
const UPSERT_TAIL = `
  ON CONFLICT(id) DO UPDATE SET
    athlete_id  = excluded.athlete_id,
    name        = excluded.name,
    sport_type  = excluded.sport_type,
    start_date  = excluded.start_date,
    distance    = excluded.distance,
    moving_time = excluded.moving_time,
    elevation   = excluded.elevation,
    country     = excluded.country,
    together    = excluded.together,
    utc_offset  = excluded.utc_offset,
    fetched_at  = excluded.fetched_at`;

/** Statements that insert or update activity rows, 8 rows to a statement. */
export function upsertActivities(db, rows) {
  const out = [];
  for (let i = 0; i < rows.length; i += ROWS_PER_INSERT) {
    const chunk = rows.slice(i, i + ROWS_PER_INSERT);
    const values = chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
    const params = chunk.flatMap((r) => [
      r.id, r.athleteId, r.name, r.sportType, r.startDate, r.distance, r.movingTime, r.elevation, r.country, r.together, r.utcOffset, r.fetchedAt,
    ]);
    out.push(db.stmt(
      `INSERT INTO activities (id, athlete_id, name, sport_type, start_date, distance, moving_time, elevation, country, together, utc_offset, fetched_at)
       VALUES ${values} ${UPSERT_TAIL}`,
      ...params,
    ));
  }
  return out;
}

/** Remembers the UTC offset of their latest activity: it decides when the week closes. */
const LATEST_OFFSET_SQL = `utc_offset = COALESCE((SELECT act.utc_offset FROM activities act
  WHERE act.athlete_id = athletes.id AND act.utc_offset IS NOT NULL ORDER BY act.start_date DESC LIMIT 1), utc_offset)`;

/** Is it this week's or, for someone already on Monday, next week's? Both are kept. */
const fromWeek = (row, week) => row.startDate + (row.utcOffset ?? week.home) * 1000 >= week.start;

export function createSync({ config, db, strava, weeks, overtakes = null, awards = null, log = console }) {
  const athleteExists = async (id) => !!(await db.one('SELECT 1 AS ok FROM athletes WHERE id = ?', id));
  const deleteActivity = (id, athleteId) =>
    db.run('DELETE FROM activities WHERE id = ? AND athlete_id = ?', id, athleteId);

  /** Tells people this athlete just passed. Never fails the caller. */
  async function checkOvertakes(athleteId, before, w) {
    try {
      await overtakes?.check(athleteId, before, w);
    } catch (err) {
      log.error(`Overtake check failed: ${err.message}`);
    }
  }

  /**
   * Replaces one athlete's rows from this week on with what Strava has. Returns the count.
   * With notify, people they overtook get a push (manual refresh, not sign-in or catch-up).
   */
  async function syncAthlete(athleteId, { notify = false, week = null } = {}) {
    const w = week ?? await weeks.current();
    const list = await strava.listActivitiesAfter(athleteId, Math.floor((w.start - FURTHEST_AHEAD_MS) / 1000) - 1);
    const now = Date.now();
    const rows = list
      .map((a) => toActivityRow(a, athleteId, now))
      .filter((r) => r && fromWeek(r, w));
    // The athlete may have been deleted while we waited on Strava.
    if (!(await athleteExists(athleteId))) return 0;
    const before = notify && overtakes ? await overtakes.sweatBefore(athleteId, w) : null;
    // One batch is one transaction: readers see the old week or the new one, never half.
    await db.batch([
      db.stmt(`DELETE FROM activities WHERE athlete_id = ? AND ${localStartSql(w, 'activities')} >= ?`, athleteId, w.start),
      ...upsertActivities(db, rows),
      db.stmt(`UPDATE athletes SET last_sync_at = ?, ${LATEST_OFFSET_SQL} WHERE id = ?`, Date.now(), athleteId),
    ]);
    await awards?.check(athleteId, w);
    if (before !== null) await checkOvertakes(athleteId, before, w);
    return rows.length;
  }

  /** Handles one Strava webhook event. Safe to run more than once, and out of order. */
  async function handleEvent(event) {
    const { object_type: type, aspect_type: aspect, object_id: rawId, owner_id: ownerId } = event ?? {};
    const objectId = Number(rawId);

    // Webhooks aren't signed: anyone who knows the subscription id could send one. So nothing is
    // deleted on an event's word alone; Strava is asked first.
    if (type === 'athlete') {
      if (String(event.updates?.authorized) === 'false') {
        const id = Number(ownerId ?? rawId);
        if (!Number.isSafeInteger(id) || !(await athleteExists(id))) return;
        let revoked;
        try {
          revoked = !(await strava.stillAuthorized(id));
        } catch (err) {
          log.warn(`Couldn't confirm a deauthorisation with Strava (${err.message}); kept the data`);
          return;
        }
        if (!revoked) {
          log.warn('Ignored a deauthorisation event: Strava still accepts that athlete\'s tokens');
          return;
        }
        // Cascades to activities, sessions and votes.
        const { changes } = await db.run('DELETE FROM athletes WHERE id = ?', id);
        if (changes) log.info('Athlete deauthorised the app; deleted their data');
      }
      return;
    }
    if (type !== 'activity' || !Number.isSafeInteger(objectId)) return;

    const athleteId = Number(ownerId);
    if (!Number.isSafeInteger(athleteId) || !(await athleteExists(athleteId))) return; // unknown owner

    // A delete is checked like a create or update: the activity is only removed if Strava no
    // longer shows it (404 or 403).
    if (aspect !== 'create' && aspect !== 'update' && aspect !== 'delete') return;

    let activity;
    try {
      activity = await strava.getActivity(athleteId, objectId);
    } catch (err) {
      if (err.status === 404 || err.status === 403) {
        await deleteActivity(objectId, athleteId);
        return;
      }
      throw err;
    }

    const w = await weeks.current();
    const row = toActivityRow(activity, athleteId);
    if (row && fromWeek(row, w)) {
      if (!(await athleteExists(athleteId))) return;
      const before = overtakes ? await overtakes.sweatBefore(athleteId, w) : null;
      await db.batch([...upsertActivities(db, [row]), db.stmt(`UPDATE athletes SET ${LATEST_OFFSET_SQL} WHERE id = ?`, athleteId)]);
      await awards?.check(athleteId, w);
      if (before !== null) await checkOvertakes(athleteId, before, w);
    } else {
      await deleteActivity(objectId, athleteId);
    }
  }

  /** Deletes data past its retention limit, in one batch. */
  async function purge(now = Date.now()) {
    const w = await weeks.current(now);
    const [a, p, s, i] = await db.batch([
      db.stmt(`DELETE FROM activities WHERE ${localStartSql(w, 'activities')} < ? OR fetched_at < ?`, w.start, now - CACHE_LIMIT_MS),
      db.stmt('DELETE FROM pending_logins WHERE created_at < ?', now - PENDING_TTL_MS),
      db.stmt('DELETE FROM sessions WHERE last_seen_at < ?', now - SESSION_IDLE_MS),
      db.stmt('DELETE FROM invite_failures WHERE at < ?', now - INVITE_WINDOW_MS),
      // Last week's results go 2 days after that week ended.
      db.stmt('DELETE FROM weekly_results WHERE week_start < ?', now + w.last * 1000 - 7 * DAY_MS - RECAP_KEEP_MS),
    ]);
    const result = { activities: a.changes, pending: p.changes, sessions: s.changes, inviteFailures: i.changes };
    if (result.activities || result.sessions) {
      log.info(`Purge: ${result.activities} activities, ${result.pending} pending logins, ${result.sessions} sessions`);
    }
    return result;
  }

  /**
   * Catch-up: re-syncs athletes not synced in the last RECONCILE_HOURS, oldest first,
   * until `budget` subrequests (shared with everything else in this invocation) are used.
   * The next run carries on where this one stopped.
   */
  async function reconcileSome({ budget = 35, now = Date.now() } = {}) {
    const due = await db.all(
      `SELECT id FROM athletes
        WHERE last_sync_at IS NULL OR last_sync_at < ?
        ORDER BY COALESCE(last_sync_at, 0), id`,
      now - config.reconcileHours * 60 * 60 * 1000,
    );
    const week = due.length ? await weeks.current(now) : null;
    let ok = 0;
    let failed = 0;
    for (const { id } of due) {
      if (db.budget.used + CALLS_PER_SYNC > budget) break;
      try {
        await syncAthlete(id, { week });
        ok++;
      } catch (err) {
        failed++;
        log.error(`Catch-up sync failed for an athlete: ${err.message}`);
      }
    }
    const left = due.length - ok - failed;
    if (ok || failed || left) log.info(`Catch-up: ${ok} synced, ${failed} failed, ${left} left for the next run`);
    return { ok, failed, left };
  }

  return { syncAthlete, handleEvent, purge, reconcileSome };
}
