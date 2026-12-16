// Create, view or delete the Strava webhook subscription.
// BASE_URL, STRAVA_CLIENT_ID and STRAVA_SUBSCRIPTION_ID come from "vars" in wrangler.jsonc.
// The two secrets aren't stored anywhere in the repo, so pass them inline:
//   STRAVA_CLIENT_SECRET=… STRAVA_WEBHOOK_VERIFY_TOKEN=… npm run webhook:create
//   STRAVA_CLIENT_SECRET=… npm run webhook:view
//   STRAVA_CLIENT_SECRET=… npm run webhook:delete [id]
// Any setting can also be given as an environment variable to override wrangler.jsonc.
import { readWranglerConfig } from '../dev/jsonc.js';

function loadConfig(command) {
  const vars = readWranglerConfig().vars ?? {};
  const get = (k) => String(process.env[k] ?? vars[k] ?? '').trim();
  const needed = ['BASE_URL', 'STRAVA_CLIENT_ID', 'STRAVA_CLIENT_SECRET'];
  if (command === 'create') needed.push('STRAVA_WEBHOOK_VERIFY_TOKEN');
  const missing = needed.filter((k) => !get(k));
  if (missing.length) {
    throw new Error(`Missing: ${missing.join(', ')}. Set vars in wrangler.jsonc; pass secrets inline, `
      + 'for example: STRAVA_CLIENT_SECRET=… npm run webhook:view');
  }
  return {
    baseUrl: get('BASE_URL').replace(/\/+$/, ''),
    clientId: get('STRAVA_CLIENT_ID'),
    clientSecret: get('STRAVA_CLIENT_SECRET'),
    webhookVerifyToken: get('STRAVA_WEBHOOK_VERIFY_TOKEN'),
    subscriptionId: get('STRAVA_SUBSCRIPTION_ID') || null,
  };
}

const API = 'https://www.strava.com/api/v3/push_subscriptions';

async function main() {
  const [command, idArg] = process.argv.slice(2);
  const config = loadConfig(command);
  const auth = { client_id: config.clientId, client_secret: config.clientSecret };

  async function view() {
    const res = await fetch(`${API}?${new URLSearchParams(auth)}`);
    const body = await res.json();
    if (!res.ok) throw new Error(`View failed (${res.status}): ${JSON.stringify(body)}`);
    return body;
  }

  if (command === 'view') {
    console.log(JSON.stringify(await view(), null, 2));
    return;
  }

  if (command === 'create') {
    const callbackUrl = `${config.baseUrl}/webhook`;
    const existing = await view();
    if (existing.length) {
      const sub = existing[0];
      if (sub.callback_url === callbackUrl) {
        console.log(`A subscription already exists for ${callbackUrl}:`);
        console.log(JSON.stringify({ id: sub.id }));
        console.log(`Set "STRAVA_SUBSCRIPTION_ID": "${sub.id}" in wrangler.jsonc, then npm run deploy.`);
        return;
      }
      console.error(`A subscription already exists for a different URL (${sub.callback_url}).`);
      console.error(`Delete it first: npm run webhook:delete ${sub.id}`);
      process.exitCode = 1;
      return;
    }
    const form = new FormData();
    for (const [k, v] of Object.entries({ ...auth, callback_url: callbackUrl, verify_token: config.webhookVerifyToken })) {
      form.append(k, v);
    }
    const res = await fetch(API, { method: 'POST', body: form });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`Create failed (${res.status}): ${JSON.stringify(body)}\n`
        + `Check the Worker is deployed and reachable at ${config.baseUrl}/healthz, and that the verify token matches the STRAVA_WEBHOOK_VERIFY_TOKEN secret.`);
    }
    console.log(JSON.stringify(body));
    console.log(`Now set "STRAVA_SUBSCRIPTION_ID": "${body.id}" in wrangler.jsonc and run npm run deploy.`);
    return;
  }

  if (command === 'delete') {
    let id = idArg || config.subscriptionId;
    if (!id) {
      const existing = await view();
      if (!existing.length) {
        console.log('No subscription to delete.');
        return;
      }
      id = existing[0].id;
    }
    const res = await fetch(`${API}/${encodeURIComponent(id)}?${new URLSearchParams(auth)}`, { method: 'DELETE' });
    if (res.status !== 204) throw new Error(`Delete failed (${res.status}): ${await res.text()}`);
    console.log(`Deleted subscription ${id}.`);
    return;
  }

  console.error('Usage: STRAVA_CLIENT_SECRET=… node scripts/webhook.js create|view|delete [id]');
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
