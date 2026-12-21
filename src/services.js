// Everything one invocation (a request, a cron run) needs, built fresh each time.
// Workers keep no state between invocations that can be relied on, and the
// subrequest budget is per invocation, so the counter lives here.
import { configFor, makeLog } from './config.js';
import { createDb } from './db.js';
import { createStrava } from './strava.js';
import { createSync } from './sync.js';
import { createTargets } from './targets.js';
import { createPush } from './push.js';
import { createOvertakes } from './overtake.js';
import { createWeekly } from './weekly.js';
import { createWeeks } from './week.js';
import { createAwards } from './awards.js';

/** Free plan: 50 subrequests (fetch + D1) per invocation. Warn when getting close. */
export const SUBREQUEST_LIMIT = 50;

export function createServices(env) {
  const config = configFor(env);
  const log = makeLog(config.logLevel);
  const db = createDb(env.DB, { used: 0 });
  const strava = createStrava({ config, db, log });
  const push = createPush({ config, db, log });
  const overtakes = createOvertakes({ db, push, log });
  const weeks = createWeeks({ config, db });
  const awards = createAwards({ db, log });
  const sync = createSync({ config, db, strava, weeks, overtakes, awards, log });
  const targets = createTargets(db);
  const weekly = createWeekly({ db, weeks, push, log });
  return {
    config, log, db, strava, push, sync, targets, weeks, weekly, awards,
    /** Logs a warning if this invocation came close to the subrequest limit. */
    checkBudget(label) {
      if (db.budget.used >= SUBREQUEST_LIMIT * 0.8) {
        log.warn(`${label} used ${db.budget.used} of ${SUBREQUEST_LIMIT} subrequests`);
      }
    },
  };
}
