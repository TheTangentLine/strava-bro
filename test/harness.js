// Starts the Worker in Node (dev/node-host.js) on an in-memory D1 (dev/d1-shim.js),
// pointed at the mock Strava. One per test file.
import { createD1 } from '../dev/d1-shim.js';
import { startHost } from '../dev/node-host.js';
import { createServices } from '../src/services.js';
import { startMockStrava } from './mock-strava.js';

export async function startTestApp(vars) {
  const mock = await startMockStrava();
  const d1 = createD1(':memory:');
  const env = {
    DB: d1.DB,
    LOG_LEVEL: 'silent',
    STRAVA_OAUTH_BASE: mock.oauthBase,
    STRAVA_API_BASE: mock.apiBase,
    ...vars,
  };
  const host = await startHost({ env });
  return {
    mock,
    env,
    host,
    base: host.url,
    /** The better-sqlite3 handle under the D1 shim, for set-up and checks. */
    db: d1.raw,
    /** A fresh set of services, as a separate Worker invocation would have. */
    services: () => createServices(env),
    async close() {
      await host.idle();
      await host.close();
      d1.close();
      await mock.close();
    },
  };
}

/** Inserts an activity row directly. */
export function insertActivity(db, r) {
  db.prepare(`
    INSERT INTO activities (id, athlete_id, name, sport_type, start_date, distance, moving_time, elevation, fetched_at)
    VALUES (@id, @athleteId, @name, @sportType, @startDate, @distance, @movingTime, @elevation, @fetchedAt)
    ON CONFLICT(id) DO UPDATE SET start_date = excluded.start_date, fetched_at = excluded.fetched_at`).run({ elevation: 0, ...r });
}
