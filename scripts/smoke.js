// Smoke test against the real Workers runtime: `wrangler dev` (workerd + a local D1),
// with Strava replaced by the mock from the tests. Run it before deploying:
//   npm run smoke
// It uses a throwaway local database in a temp folder and touches nothing on Cloudflare.
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startMockStrava } from '../test/mock-strava.js';
import { ROOT } from '../dev/jsonc.js';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

const mock = await startMockStrava();
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const persist = fs.mkdtempSync(path.join(os.tmpdir(), 'leaderboard-smoke-'));
const wrangler = path.join(ROOT, 'node_modules', '.bin', 'wrangler');
const quietEnv = { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true', CI: '1' };

const vars = {
  BASE_URL: base,
  STRAVA_CLIENT_ID: '12345',
  STRAVA_CLIENT_SECRET: 'smoke-secret',
  STRAVA_WEBHOOK_VERIFY_TOKEN: 'smoke-verify',
  STRAVA_SUBSCRIPTION_ID: '',
  INVITE_CODE: 'smoke',
  LOG_LEVEL: 'warn',
  STRAVA_OAUTH_BASE: mock.oauthBase,
  STRAVA_API_BASE: mock.apiBase,
};

let dev;
let log = '';
let exitCode = 0;
try {
  console.log('Applying migrations to a temporary local D1…');
  const migrate = spawnSync(wrangler,
    ['d1', 'migrations', 'apply', 'leaderboard', '--local', '--persist-to', persist],
    { cwd: ROOT, env: quietEnv, encoding: 'utf8' });
  if (migrate.status !== 0) throw new Error(`Migrations failed:\n${migrate.stdout}\n${migrate.stderr}`);

  console.log(`Starting wrangler dev on ${base}…`);
  dev = spawn(wrangler, [
    'dev', '--port', String(port), '--ip', '127.0.0.1', '--persist-to', persist, '--test-scheduled',
    ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`]),
  ], { cwd: ROOT, env: quietEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  dev.stdout.on('data', (d) => { log += d; });
  dev.stderr.on('data', (d) => { log += d; });

  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) break;
    } catch { /* not up yet */ }
    if (i > 120 || dev.exitCode !== null) throw new Error(`wrangler dev didn't start:\n${log}`);
    await new Promise((r) => setTimeout(r, 500));
  }

  const checks = [];
  const check = async (name, fn) => {
    await fn();
    checks.push(name);
    console.log(`  ✓ ${name}`);
  };
  const cookies = new Map();
  const call = async (method, p, json, extra = {}) => {
    const res = await fetch(base + p, {
      method,
      redirect: 'manual',
      headers: {
        ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(cookies.size ? { Cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...extra,
      },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const [k, v] = pair.split('=');
      if (v && !/max-age=0/i.test(c)) cookies.set(k, v);
      else cookies.delete(k);
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* html */ }
    return { res, status: res.status, data, text };
  };

  await check('static files from public/ with _headers', async () => {
    const r = await call('GET', '/');
    assert.equal(r.status, 200);
    assert.match(r.text, /<canvas id="scene"/);
    assert.equal(r.res.headers.get('cache-control'), 'no-cache');
    assert.match(r.res.headers.get('content-security-policy') ?? '', /script-src 'self'/);
    const three = await call('GET', '/vendor/three.js');
    assert.equal(three.status, 200);
  });

  await check('Worker routes with security headers', async () => {
    const r = await call('GET', '/api/me');
    assert.equal(r.status, 401);
    assert.equal(r.res.headers.get('cache-control'), 'no-store');
    assert.match(r.res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.equal((await call('POST', '/api/me', undefined, { 'Content-Type': 'text/plain' })).status, 415);
  });

  await check('webhook verification', async () => {
    const ok = await call('GET', '/webhook?hub.mode=subscribe&hub.challenge=c1&hub.verify_token=smoke-verify');
    assert.deepEqual(ok.data, { 'hub.challenge': 'c1' });
    assert.equal((await call('GET', '/webhook?hub.mode=subscribe&hub.challenge=c1&hub.verify_token=no')).status, 403);
  });

  const now = Date.now();
  mock.setAthlete(7, 'Smoke', 'Test');
  mock.addActivity({ id: 70001, athleteId: 7, start: now - 60_000, sportType: 'Run', distance: 5000, movingTime: 1500 });

  await check('sign-in: invite code, Strava callback, session cookie', async () => {
    assert.equal((await call('POST', '/auth/start', { inviteCode: 'wrong' })).status, 403);
    const start = await call('POST', '/auth/start', { inviteCode: 'SMOKE' });
    assert.equal(start.status, 200);
    const state = new URL(start.data.url).searchParams.get('state');
    const cb = await call('GET', `/auth/callback?code=code-7&state=${state}&scope=read,activity:read`);
    assert.equal(cb.status, 303, cb.text);
    assert.ok(cookies.has('sid'));
  });

  await check('onboarding and leaderboard (first sync ran in the callback)', async () => {
    const me = await call('POST', '/api/me', { nickname: 'Smoke', shareOptIn: true });
    assert.equal(me.data.nickname, 'Smoke');
    const board = await call('GET', '/api/leaderboard');
    // Only counts if the mock activity falls in this week; early on a Monday it may not.
    assert.equal(board.status, 200);
    assert.equal(board.data.me.nickname, 'Smoke');
    assert.equal(board.data.entries.length, 1);
  });

  await check('webhook event processed after the 200 (waitUntil)', async () => {
    mock.addActivity({ id: 70002, athleteId: 7, start: now - 30_000, sportType: 'Walk', distance: 2000, movingTime: 1200 });
    const before = (await call('GET', '/api/leaderboard')).data.me.activities;
    const r = await call('POST', '/webhook', {
      object_type: 'activity', aspect_type: 'create', object_id: 70002, owner_id: 7, subscription_id: 1, updates: {},
    });
    assert.equal(r.status, 200);
    let after = before;
    for (let i = 0; i < 20 && after === before; i++) {
      await new Promise((res) => setTimeout(res, 150));
      after = (await call('GET', '/api/leaderboard')).data.me.activities;
    }
    assert.equal(after, before + 1);
  });

  await check('group target: propose, then active (only member)', async () => {
    const r = await call('POST', '/api/target', { run: 10_000, walk: 5_000 });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.data.active?.run, r.data.active?.walk], [10_000, 5_000]);
  });

  await check('cron triggers: purge and catch-up', async () => {
    for (const cron of ['*/15 * * * *', '0 * * * *']) {
      const r = await fetch(`${base}/__scheduled?cron=${encodeURIComponent(cron)}`);
      assert.equal(r.status, 200, cron);
    }
  });

  await check('disconnect revokes and deletes', async () => {
    const r = await call('POST', '/api/disconnect', {});
    assert.deepEqual(r.data, { ok: true });
    assert.equal(mock.calls.revokes.at(-1).athleteId, 7);
    assert.equal((await call('GET', '/api/me')).status, 401);
  });

  if (/Error|exception/i.test(log.replace(/LOG_LEVEL.*\n/g, ''))) {
    console.log('\nwrangler dev printed errors:\n' + log);
  }
  console.log(`\nSmoke test passed (${checks.length} checks) on the Workers runtime.`);
} catch (err) {
  exitCode = 1;
  console.error(`\nSmoke test FAILED: ${err.stack || err.message}`);
  if (log) console.error(`\n--- wrangler dev output ---\n${log}`);
} finally {
  dev?.kill('SIGTERM');
  await mock.close();
  fs.rmSync(persist, { recursive: true, force: true });
  process.exit(exitCode);
}
