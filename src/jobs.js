// Cron Trigger jobs. (Kept out of src/index.js: a Worker's main module may only export handlers.)
import { createServices } from './services.js';

/** Must match the first cron in wrangler.jsonc. Every other cron runs the catch-up too. */
export const PURGE_CRON = '*/15 * * * *';
/** Subrequests the catch-up may use, leaving room under the limit of 50 for the purge and logging. */
export const CATCH_UP_BUDGET = 35;

/** Runs the job for one cron firing. */
export async function runScheduled(cron, env) {
  const { sync, log, checkBudget } = createServices(env);
  try {
    await sync.purge();
    if (cron !== PURGE_CRON) await sync.reconcileSome({ budget: CATCH_UP_BUDGET });
  } catch (err) {
    log.error(`Cron ${cron} failed: ${err.message}`);
  } finally {
    checkBudget(`Cron ${cron}`);
  }
}
