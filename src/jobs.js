// Cron Trigger jobs. (Kept out of src/index.js: a Worker's main module may only export handlers.)
import { createServices } from './services.js';

/** Must match the cron in wrangler.jsonc. */
export const CRON = '*/15 * * * *';
/** Subrequests the catch-up may use, leaving room under the limit of 50 for the purge and logging. */
export const CATCH_UP_BUDGET = 35;

/** Runs the job for one cron firing. `now` is only ever changed by tests. */
export async function runScheduled(cron, env, now = Date.now()) {
  const { sync, weekly, log, checkBudget } = createServices(env);
  try {
    // First, while last week's activities still exist: save the recap and update streaks.
    await weekly.closeWeekIfNeeded(now);
    await sync.purge(now);
    await sync.reconcileSome({ budget: CATCH_UP_BUDGET, now });
  } catch (err) {
    log.error(`Cron ${cron} failed: ${err.message}`);
  } finally {
    checkBudget(`Cron ${cron}`);
  }
}
