// Worker entry point: HTTP requests go to the Hono app, Cron Triggers to the jobs.
// Static files in public/ are served by Cloudflare before this runs (see wrangler.jsonc).
// Only the default export is allowed here: workerd treats every export as a handler.
import { createApp } from './app.js';
import { runScheduled } from './jobs.js';

const app = createApp();

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled: (controller, env, ctx) => ctx.waitUntil(runScheduled(controller.cron, env)),
};
