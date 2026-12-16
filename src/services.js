// Everything one invocation (a request, a cron run) needs, built fresh each time.
// Workers keep no state between invocations that can be relied on, and the
// subrequest budget is per invocation, so the counter lives here.
import { configFor, makeLog } from './config.js';
import { createDb } from './db.js';
import { createStrava } from './strava.js';
import { createSync } from './sync.js';
import { createTargets } from './targets.js';

/** Free plan: 50 subrequests (fetch + D1) per invocation. Warn when getting close. */
export const SUBREQUEST_LIMIT = 50;

export function createServices(env) {
  const config = configFor(env);
  const log = makeLog(config.logLevel);
  const db = createDb(env.DB, { used: 0 });
  const strava = createStrava({ config, db, log });
  const sync = createSync({ config, db, strava, log });
  const targets = createTargets(db);
  return {
    config, log, db, strava, sync, targets,
    /** Logs a warning if this invocation came close to the subrequest limit. */
    checkBudget(label) {
      if (db.budget.used >= SUBREQUEST_LIMIT * 0.8) {
        log.warn(`${label} used ${db.budget.used} of ${SUBREQUEST_LIMIT} subrequests`);
      }
    },
  };
}
