# 11. Hosting on Cloudflare Workers + D1 (free)

The backend runs on **Cloudflare Workers**, with **D1** as the database. It's free, always on, and has no server, tunnel or sleep settings to manage. This doc explains how it works on Cloudflare, and how to deploy it.

It replaces [Deployment](07-deployment.md), which describes the earlier self-hosted Node version (kept as a backup, see the note there). Everything else (flows, API shapes, the web app, Strava rules) is the same as in the other docs. Only the runtime underneath changed.

| | Ubuntu machine (before) | Cloudflare Workers + D1 (now) |
|---|---|---|
| Cost | Free (your electricity) | Free plan |
| Always on | Only while the machine is awake | Yes |
| Public HTTPS | Tailscale Funnel or Cloudflare Tunnel | Built in: `https://<name>.<account>.workers.dev` |
| Database | SQLite file via `better-sqlite3` | D1 (SQLite, managed) |
| Background jobs | `setInterval` in `server.js` | Cron Triggers |
| Webhook work after replying | In-process promise queue | `ctx.waitUntil()` |
| Backups | `cron` + `sqlite3 .backup` | D1 Time Travel (7 days on Free), plus `wrangler d1 export` |
| Logs | `journalctl` | `wrangler tail` and the dashboard |

---

## 1. Architecture on Cloudflare

```mermaid
flowchart LR
    subgraph Phones["Friends' iPhones"]
        PWA["Home Screen web app"]
    end

    subgraph CF["Cloudflare (one Worker, one hostname)"]
        ASSETS["Static assets<br/>public/ (HTML, JS, CSS, three.js, icons)"]
        W["Worker<br/>fetch(): /api, /auth, /webhook, /healthz<br/>scheduled(): purge, catch-up"]
        D1[("D1 database<br/>leaderboard")]
        CRON["Cron Triggers<br/>every 15 min, every 6 h"]
    end

    subgraph Strava["Strava"]
        OAUTH["OAuth"]
        API["REST API"]
        HOOK["Webhook sender"]
    end

    PWA <-- "HTTPS" --> ASSETS
    PWA <-- "HTTPS, JSON" --> W
    W <--> D1
    CRON -.-> W
    W -- "token, refresh, revoke" --> OAUTH
    W -- "activities" --> API
    HOOK -- "POST /webhook" --> W
```

The frontend and the API are still served from **one hostname**. That matters for the same reasons as before: the `sid` cookie stays first-party on iPhone, and the JSON-only CSRF rule still works. See [the one-host note](#9-why-not-split-frontend-and-backend).

### How a request is routed

```mermaid
flowchart TB
    REQ["Request to your workers.dev host"] --> M{"Path matches<br/>run_worker_first?<br/>/api/*, /auth/*, /webhook, /healthz"}
    M -- "yes" --> W["Worker fetch() handler"]
    M -- "no" --> A{"File in public/?"}
    A -- "yes" --> F["Served straight from the asset store<br/>headers from public/_headers"]
    A -- "no" --> W
    W --> R{"Route"}
    R --> API["/api/* handlers"]
    R --> AUTH["/auth/* handlers"]
    R --> WH["/webhook"]
    R --> NF["404 JSON"]
```

Static files never wake the Worker, so they don't count against the Worker request allowance.

---

## 2. Free plan limits, and how this app fits

Numbers are from Cloudflare's docs at the time of writing. Check [Workers limits](https://developers.cloudflare.com/workers/platform/limits) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits) before relying on them.

| Limit (Free) | Value | This app, 6 people |
|---|---|---|
| Worker requests | 100,000 a day | A few hundred a day (app opens, polling during sign-in, webhooks) |
| CPU time per invocation | 10 ms | Waiting on `fetch` or D1 doesn't count. JSON and SHA-256 work is well under 1 ms. |
| Subrequests per invocation | 50 | **This is the one to design around.** D1 queries count toward it too. See below. |
| Background time after the response (`waitUntil`) | Up to 30 s | One webhook event: a token check, one Strava fetch, one D1 write |
| Cron Triggers | 5 per account | 2 |
| D1 storage | 5 GB total, 500 MB per database | Under 1 MB |
| D1 rows read | 5 million a day | Thousands |
| D1 rows written | 100,000 a day | Hundreds |
| D1 Time Travel | 7 days | Point-in-time restore, always on |

### The 50-subrequest budget

Every `fetch` to Strava **and every D1 query** in one invocation counts toward 50. A `DB.batch([...])` sends several statements in one call; budget it as one call per statement to be safe.

| Invocation | Strava calls | D1 calls | Total | OK? |
|---|---|---|---|---|
| `GET /api/leaderboard` | 0 | about 6 (session, totals, my activities, target state) | 6 | Yes |
| `GET /auth/callback` (new athlete) | 2 to 3 (token, list activities, maybe a page 2) | about 8 | about 11 | Yes |
| `POST /webhook` (activity event) | 1 to 2 (fetch, maybe a refresh) | about 4 | about 6 | Yes |
| Cron: purge | 0 | 4 | 4 | Yes |
| Cron: catch-up, **6 athletes** | 6 to 12 | about 18 | about 30 | Yes, with headroom |
| Cron: catch-up, 10 athletes, all needing a refresh | 20 | about 30 | about 50 | **Too close** |

**Rule:** the catch-up cron processes athletes **in batches** under a fixed budget of 35 calls, oldest `last_sync_at` first, and only athletes not synced for `RECONCILE_HOURS` (6). It stops when the budget is used, and the next run carries on. It runs **hourly**, so even a large group is fully re-synced every 6 hours. See [section 6](#6-background-jobs-cron-triggers).

The code counts every D1 call and every Strava `fetch` on a per-invocation counter (`db.budget.used`, in `src/db.js` and `src/strava.js`). A batch counts as one per statement. Activities are written 12 to a statement (96 bound parameters, under D1's 100), so a 100-activity week is 9 insert statements, not 100. Any invocation that uses 40 or more logs a warning.

If you ever outgrow the free plan, Workers Paid ($5 a month) raises subrequests to 10,000, CPU time to 30 s, and Time Travel to 30 days.

---

## 3. Repository layout

```text
weekly-leaderboard/
├── wrangler.jsonc               # Worker, assets, D1 binding, crons, vars
├── package.json                 # scripts: dev, deploy, db:migrate:*, test, smoke, demo, webhook:*
├── .dev.vars.example            # copy to .dev.vars: local secrets for `wrangler dev` (gitignored)
├── migrations/
│   ├── 0001_init.sql            # tables from the data model doc
│   └── 0002_worker_state.sql    # refresh lock, invite failures, app state
├── src/
│   ├── index.js                 # export default { fetch, scheduled }, nothing else
│   ├── app.js                   # router (Hono), middleware, routes
│   ├── jobs.js                  # cron jobs: purge, budgeted catch-up
│   ├── services.js              # per-invocation wiring: config, db, strava, sync, targets
│   ├── config.js                # reads env, validates; LOG_LEVEL logger
│   ├── db.js                    # D1 helper: one, all, run, stmt, batch; counts the budget
│   ├── strava.js                # OAuth and API; refresh lease in D1; 429 backoff in app_state
│   ├── sync.js                  # syncAthlete, handleEvent, purge, reconcileSome
│   ├── leaderboard.js           # weekly totals (same SQL, async)
│   ├── targets.js               # group target (same rules, read then batch)
│   ├── names.js
│   └── time.js
├── public/                      # the web app, served by Cloudflare
│   └── _headers                 # headers for static files
├── dev/                         # Node-only helpers for tests and the demo (never deployed)
│   ├── d1-shim.js               # D1 API over better-sqlite3, applies migrations/
│   ├── node-host.js             # routes like Cloudflare: run_worker_first, public/, _headers
│   └── jsonc.js                 # reads wrangler.jsonc
├── scripts/
│   ├── webhook.js               # create, view, delete the Strava subscription
│   ├── smoke.js                 # end-to-end check on the real runtime (wrangler dev)
│   └── demo.js                  # the app with made-up friends and a fake Strava
└── test/
    ├── harness.js               # starts the Worker on node-host + d1-shim + mock Strava
    ├── mock-strava.js
    ├── time.test.js
    ├── unit.test.js
    ├── e2e.test.js
    └── targets.test.js
```

The self-hosted Node version (Express, `better-sqlite3` in production, systemd) isn't in this tree. A copy is kept as `strava-bro-node-backend-backup.tar.gz` next to the project folder. Commit or tag it if you want it in git history.

---

## 4. Configuration

### `wrangler.jsonc`

```jsonc
// Cloudflare Workers + D1 configuration. See docs/11-cloudflare-workers.md.
{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "weekly-leaderboard", // becomes weekly-leaderboard.<your-subdomain>.workers.dev
  "main": "src/index.js",
  "compatibility_date": "2026-12-01",
  "compatibility_flags": ["nodejs_compat"], // node:crypto for hashing and random tokens

  // public/ is served straight from Cloudflare's edge. Only these paths run the Worker
  // first; anything else runs it only when there's no file.
  "assets": {
    "directory": "./public",
    "run_worker_first": ["/api/*", "/auth/*", "/webhook", "/healthz"]
  },

  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "leaderboard",
      // Paste the id `npx wrangler d1 create leaderboard` prints. Local dev works without it.
      "database_id": "00000000-0000-0000-0000-000000000000",
      "migrations_dir": "migrations"
    }
  ],

  // Times are UTC. The first must match PURGE_CRON in src/jobs.js; the second runs the
  // catch-up (and a purge), a few athletes per run within the subrequest budget.
  "triggers": {
    "crons": ["*/15 * * * *", "0 * * * *"]
  },

  // Not secret. Secrets (STRAVA_CLIENT_SECRET, STRAVA_WEBHOOK_VERIFY_TOKEN, optional INVITE_CODE)
  // go in with `npx wrangler secret put`, and in .dev.vars for local development.
  "vars": {
    "BASE_URL": "https://weekly-leaderboard.example.workers.dev",
    "STRAVA_CLIENT_ID": "",
    "LEADERBOARD_TZ": "Australia/Brisbane",
    "STRAVA_SUBSCRIPTION_ID": "", // fill in after `npm run webhook:create`, then deploy again
    "RECONCILE_HOURS": "6",
    "VAPID_PUBLIC_KEY": "" // optional, from `npm run vapid`
  },

  "observability": { "enabled": true } // logs in the Cloudflare dashboard
}
```

### Secrets

Secrets never go in `wrangler.jsonc` or git:

```bash
npx wrangler secret put STRAVA_CLIENT_SECRET
npx wrangler secret put STRAVA_WEBHOOK_VERIFY_TOKEN   # openssl rand -hex 16
npx wrangler secret put INVITE_CODE                 # optional: the first room's code
npx wrangler secret put VAPID_PRIVATE_KEY           # optional, for push: npm run vapid
```

Push notifications are optional. `npm run vapid` prints a key pair: put the public key in `vars` as `VAPID_PUBLIC_KEY` and the private key in the secret. Keep the same pair afterwards, or everyone has to turn notifications on again.

For local development, copy `.dev.vars.example` to `.dev.vars` (gitignored) and fill it in. It sets `BASE_URL=http://localhost:8787`, which overrides the var.

### Settings: before and after

| Setting | Node (`.env`) | Workers |
|---|---|---|
| `BASE_URL` | `.env` | `vars` |
| `PORT`, `HOST` | `.env` | Gone (Cloudflare handles it) |
| `STRAVA_CLIENT_ID` | `.env` | `vars` (it isn't secret) |
| `STRAVA_CLIENT_SECRET` | `.env` | **secret** |
| `STRAVA_WEBHOOK_VERIFY_TOKEN` | `.env` | **secret** |
| `STRAVA_SUBSCRIPTION_ID` | `.env` | `vars` |
| `INVITE_CODE` | `.env` | **secret**, optional: the first room's code. More rooms: `npm run room -- create "Name"` |
| `LEADERBOARD_TZ` | `.env` | `vars` |
| `DB_PATH` | `.env` | Gone (the `DB` binding) |
| `RECONCILE_HOURS` | `.env` (timer interval) | `vars`: the catch-up re-syncs athletes not synced for this long. How often it *runs* is the second cron. |
| `LOG_LEVEL` | — | Optional var: `info` (default), `warn`, `error` or `silent` |
| `STRAVA_OAUTH_BASE`, `STRAVA_API_BASE` | Tests only | Tests, the demo and `npm run smoke` only |

`loadConfig(env)` keeps its validation, but reads the Worker's `env` object instead of `process.env`. `configFor(env)` caches the result per `env` object.

### `public/_headers`

Static files are served without running the Worker, so their headers come from this file:

```text
/*
  Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'
  X-Content-Type-Options: nosniff
  Referrer-Policy: same-origin

/*.html
  Cache-Control: no-cache
/*.js
  Cache-Control: no-cache
/*.css
  Cache-Control: no-cache
/manifest.webmanifest
  Cache-Control: no-cache
/
  Cache-Control: no-cache
```

Responses from the Worker (API, callback pages) set the same security headers in middleware, as `app.js` does today.

---

## 5. How the code changed, module by module

### What changed and why

| Node version | Workers | Why |
|---|---|---|
| `better-sqlite3`, synchronous | D1, every call `await`ed | D1 is a remote, async database |
| `db.transaction(fn)` | `DB.batch([stmt, stmt, …])` | D1 has no interactive transactions. A batch runs as one transaction: all or nothing. |
| Express 5 | [Hono](https://hono.dev) (small, Express-like, made for Workers) | Express needs Node's HTTP server |
| `express.static` | Static assets plus `_headers` | Served by Cloudflare, not the Worker |
| `setInterval` timers | `scheduled()` with two crons | Workers don't run between requests |
| Promise-chain webhook queue | `ctx.waitUntil(handleEvent(e))` per request | No long-lived process to hold a queue |
| In-memory `refreshing` map | Lock row in D1 | Requests can run in different isolates at the same time |
| In-memory invite failure list | `invite_failures` table | Same reason |
| In-memory `blockedUntil` (Strava 429) | `app_state` row | Same reason |
| `node:crypto` | Same, via `nodejs_compat` | `createHash`, `randomBytes` and `timingSafeEqual` work |
| `process.env` | `env` argument | Workers pass bindings and vars to handlers |

### Unchanged files

- `time.js`: `Intl.DateTimeFormat` with `timeZone` works in Workers.
- `names.js`
- `public/*`: the frontend is the same, apart from a "Where" line in the Settings privacy note.
- `test/mock-strava.js`, `test/time.test.js`

### `src/index.js` (entry point)

```js
import { createApp } from './app.js';
import { runScheduled } from './jobs.js';

const app = createApp();

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  scheduled: (controller, env, ctx) => ctx.waitUntil(runScheduled(controller.cron, env)),
};
```

**Only the default export.** workerd treats every named export of the main module as a handler (for Durable Objects and entrypoints). A named constant there, such as `export const CATCH_UP_BUDGET = 35`, stops the Worker from starting. That's why the cron code and its constants live in `src/jobs.js`.

`createServices(env)` (`src/services.js`) wires `config`, `log`, `db`, `strava`, `sync` and `targets` for one invocation, with a fresh subrequest counter. The Hono app builds one per request in its first middleware; the cron builds one per run.

### `src/db.js`

A small helper over the binding. Every call increments the invocation's budget counter:

```js
export function createDb(d1, budget = { used: 0 }) {
  const prepare = (sql, params) => {
    const s = d1.prepare(sql);
    return params.length ? s.bind(...params.map((p) => bindable(p, sql))) : s;
  };
  return {
    budget,
    async one(sql, ...params) { budget.used++; return (await prepare(sql, params).first()) ?? null; },
    async all(sql, ...params) { budget.used++; return (await prepare(sql, params).all()).results ?? []; },
    async run(sql, ...params) { budget.used++; const { meta } = await prepare(sql, params).run();
                                return { changes: meta?.changes ?? 0, lastRowId: meta?.last_row_id ?? null }; },
    stmt: (sql, ...params) => prepare(sql, params),                       // for batch()
    async batch(list) { budget.used += list.length; /* … */ return (await d1.batch(list)).map(/* … */); },
  };
}
```

`bindable()` throws on `undefined` (D1 would fail with a vaguer error) and turns booleans into 1 or 0. Named parameters (`@id`) became positional (`?`), because D1 binds by position.

**Replacing the week for one athlete** (was a `better-sqlite3` transaction) is one batch, so readers see the old week or the new one, never half:

```js
await db.batch([
  db.stmt('DELETE FROM activities WHERE athlete_id = ? AND start_date >= ? AND start_date < ?', id, start, end),
  ...upsertActivities(db, rows),     // multi-row INSERT … ON CONFLICT, 12 rows per statement
  db.stmt('UPDATE athletes SET last_sync_at = ? WHERE id = ?', Date.now(), id),
]);
```

### `src/app.js` (Hono)

```js
export function createApp() {
  const app = new Hono();

  app.use('*', async (c, next) => {          // per-invocation services, then security headers
    c.set('svc', createServices(c.env));
    await next();
    c.res.headers.set('Content-Security-Policy', CSP);
    c.res.headers.set('X-Content-Type-Options', 'nosniff');
    c.res.headers.set('Referrer-Policy', 'same-origin');
    c.get('svc').checkBudget(`${c.req.method} ${c.req.path}`);
  });
  app.use('/api/*', noStore);
  app.use('/api/*', requireJson, requireUser);
  // …the same routes and handlers as the Node version, with `await` on every db call
  return app;
}
```

- **Body size:** `readJson(c, limit)` checks `Content-Length`, then the actual bytes (10 kB, or 20 kB for `/webhook`), and returns 413 above it. Bad JSON is a 400.
- **JSON-only POSTs:** `requireJson` checks `Content-Type` as before, and returns 415 otherwise.
- **Cookies:** `setCookie(c, 'sid', token, { httpOnly: true, sameSite: 'Lax', secure, path: '/', maxAge: 180 * 86400 })`. `secure` is on whenever `BASE_URL` is `https://`, which `workers.dev` always is.
- **Sessions:** `last_seen_at` is updated at most once an hour per session, not on every request. That saves a D1 write on most requests; the 180-day idle purge doesn't need more precision.
- **`/auth/status`:** the session is only issued if the `DELETE` of the pending login changed a row, so two simultaneous polls with the same claim can't both get a session.
- **`/healthz`:** also runs `SELECT 1` against D1, so it checks the database too.

### `src/strava.js`: the refresh lock

Strava may issue a new refresh token on each refresh, and the old one stops working. Two concurrent refreshes for one athlete can therefore lock them out. In Node an in-memory map prevented this. On Workers, use a **lease row** in D1:

```mermaid
sequenceDiagram
    participant A as Invocation A
    participant B as Invocation B
    participant D as D1
    participant S as Strava

    A->>D: UPDATE athletes SET refresh_lock_until = now+15s<br/>WHERE id = ? AND (lock IS NULL OR lock < now)
    D-->>A: changes = 1 (A holds the lease)
    B->>D: same UPDATE
    D-->>B: changes = 0 (someone else is refreshing)
    A->>S: POST /oauth/token (refresh_token)
    S-->>A: new access and refresh tokens
    A->>D: save tokens, clear refresh_lock_until
    loop every 300 ms, up to 5 s
        B->>D: read athlete
    end
    D-->>B: fresh token (expires_at well in the future)
```

```js
async function accessToken(athleteId, { force = false } = {}) {
  const current = await db.one('SELECT access_token, expires_at FROM athletes WHERE id = ?', athleteId);
  if (!current) throw new StravaError('Unknown athlete', 404);
  if (!force && fresh(current)) return current.access_token;

  // Take the lease. RETURNING gives the newest refresh token in the same call:
  // Strava may have rotated it if someone else refreshed a moment ago.
  const now = Date.now();
  const leased = await db.one(
    `UPDATE athletes SET refresh_lock_until = ?
      WHERE id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)
      RETURNING access_token, refresh_token, expires_at`, now + 20_000, athleteId, now);

  if (leased) {
    // …if someone refreshed between our read and the lease, release it and use their token.
    // Otherwise refresh with leased.refresh_token, then save the tokens and clear the lease
    // in one UPDATE. On failure, clear the lease and rethrow.
  }

  for (let i = 0; i < 16; i++) {                       // someone else is refreshing
    await sleep(300);
    const row = await db.one('SELECT access_token, expires_at, refresh_lock_until FROM athletes WHERE id = ?', athleteId);
    if (row.access_token !== current.access_token && fresh(row)) return row.access_token;
    if (!row.refresh_lock_until) break;                // released without a new token: it failed
  }
  throw new StravaError('Token refresh is taking too long', 503);
}
```

A lease left behind by a crashed invocation expires after 20 seconds, and the next caller takes it over. Signing in again also clears it.

Waiting doesn't use CPU time, but each poll is a D1 call against the 50 budget. 16 polls is the worst case, and it only happens when two invocations collide.

**Strava 429 backoff:** store `strava_blocked_until` in `app_state`. Read it before each Strava call. That's one extra D1 read per invocation, so cache it on the per-invocation services object.

**Revoke:** the Basic auth header uses `btoa()`.

### `src/sync.js`

| Function | Change |
|---|---|
| `toActivityRow` | Unchanged |
| `syncAthlete(id)` | `await` everything. Replace the week with one `db.batch()`: a delete, the inserts (12 rows per statement), and `last_sync_at`. |
| `handleEvent(event)` | Unchanged logic, made async. Called from `ctx.waitUntil()`. |
| `purge()` | Four `DELETE`s in one batch: activities, pending logins, sessions, and `invite_failures` older than an hour |
| `reconcileAll()` | Became **`reconcileSome({ budget })`**: athletes not synced for `RECONCILE_HOURS`, oldest `last_sync_at` first. Before each athlete it checks there are still 10 calls left in the budget, otherwise it stops. Returns `{ ok, failed, left }`. |

### `src/targets.js`

The rules are unchanged. `resolve()`, `propose()`, `vote()` and `withdraw()` were `better-sqlite3` transactions. On D1:

- Read what's needed first (pending row, votes, sharing members).
- Write with one `db.batch([...])`, so the write is atomic.
- Guard against races with conditions in the SQL itself. For example, the vote insert uses `INSERT … SELECT … WHERE EXISTS (SELECT 1 FROM targets WHERE id = ? AND status = 'pending')`, and activation uses `UPDATE targets SET status = 'active' WHERE id = ? AND status = 'pending'`. If the condition didn't hold, `changes` is 0 and the handler returns 409, as before.
- A decline is a single `DELETE … WHERE id = ? AND status = 'pending'`.
- As a last line of defence, two partial unique indexes in `0001_init.sql` make it impossible to have two pending or two active targets at once.
- `state()` reads the target rows (with the proposer's nickname joined in), the sharing members and the votes: 3 D1 calls, plus a 2-statement batch when a proposal becomes active.

### `src/leaderboard.js`

The SQL is unchanged. `.all()` became `await db.all(...)`. The board and the target state are read in parallel. The extra all-sport totals for target progress are read only when the sport filter isn't `all`.

---

## 5a. Database migrations

`migrations/0001_init.sql` contains the tables from [Data model](05-data-model.md), including `targets` and `target_votes`, plus two partial unique indexes (at most one pending and one active target). It has no `PRAGMA` lines: D1 always runs in WAL mode, and foreign keys are enforced by default.

`migrations/0002_worker_state.sql` adds what the in-memory state used to hold:

```sql
-- Lease for refreshing a Strava token (epoch ms), so two invocations don't refresh at once.
ALTER TABLE athletes ADD COLUMN refresh_lock_until INTEGER;

-- Wrong invite codes, for the 20-per-hour lockout on /auth/start.
CREATE TABLE IF NOT EXISTS invite_failures (
  at INTEGER NOT NULL           -- epoch ms
);
CREATE INDEX IF NOT EXISTS invite_failures_at ON invite_failures(at);

-- Small key-value state shared by all invocations (for example strava_blocked_until).
CREATE TABLE IF NOT EXISTS app_state (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
```

Commands:

```bash
npm run db:migrate:local      # for wrangler dev
npm run db:migrate:remote     # production
npx wrangler d1 migrations create leaderboard <name>      # a new migration later
```

The invite lockout on D1:

```sql
-- on a wrong code
INSERT INTO invite_failures (at) VALUES (?);
-- before checking a code
SELECT COUNT(*) AS n FROM invite_failures WHERE at > ?;   -- now - 1 hour; 429 if n >= 20
```

`purge()` deletes rows older than an hour.

---

## 6. Background jobs (Cron Triggers)

```mermaid
flowchart TB
    C15(["Cron */15 * * * *"]) --> P["purge()"]
    P --> P1["Delete activities before this Monday 00:00 (LEADERBOARD_TZ)"]
    P --> P2["Delete activities fetched more than 7 days ago"]
    P --> P3["Delete pending logins older than 15 min"]
    P --> P4["Delete sessions idle more than 180 days"]
    P --> P5["Delete invite_failures older than 1 hour"]
    P --> P6["Delete weekly_results 2 days after their week"]

    C6(["Cron 0 * * * * (hourly)"]) --> P
    C6 --> R["reconcileSome(budget 35)"]
    R --> R1["Athletes not synced for RECONCILE_HOURS,<br/>oldest last_sync_at first"]
    R1 --> R2{"10 calls left<br/>in the budget?<br/>(5 to 9 used each)"}
    R2 -- "yes" --> R3["syncAthlete(id)<br/>errors logged, carry on"]
    R3 --> R2
    R2 -- "no" --> R4["Stop. The next run picks up the rest."]
```

- Cron times are **UTC**. "Every 15 minutes" and "hourly" don't depend on time zone. The week boundary still comes from `LEADERBOARD_TZ` in `currentWeek()`.
- `runScheduled(cron, env)` in `src/jobs.js` first closes last week if Monday has passed (`closeWeekIfNeeded`: results, streaks, recap push; once per week, claimed in `app_state`), then purges. Any cron other than `*/15 * * * *` (`PURGE_CRON`) then runs the catch-up. If you change the first cron in `wrangler.jsonc`, change `PURGE_CRON` too (a unit test checks they match).
- An athlete whose tokens no longer work (for example, they revoked access while a webhook was missed) fails every run and stays first in line. That costs one slot per run until a deauthorisation webhook or a new sign-in sorts it out.
- A cron has no client waiting for it, but it still has the same CPU and subrequest limits.
- **Webhook gaps** (Strava gave up during an outage) are much rarer than at home, because the Worker is always reachable. The catch-up stays as a safety net and for missed events.

To test a cron locally:

```bash
npx wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=*/15+*+*+*+*"
```

---

## 6a. Webhooks on Workers

```mermaid
sequenceDiagram
    autonumber
    participant S as Strava
    participant W as Worker
    participant D as D1

    S->>W: POST /webhook (event)
    W->>W: Check size and subscription_id
    W->>W: ctx.waitUntil(handleEvent(event))
    W-->>S: 200 (immediately, well within 2 s)
    Note over W: Up to 30 s more to finish
    W->>D: Read athlete and tokens
    W->>S: GET /activities/{id} (refresh first if needed)
    W->>D: Upsert or delete
```

**No global ordering.** Node handled events one at a time through a queue. On Workers, two events for the same activity can be processed at the same time. That's acceptable:

- Each handler fetches the **current** state from Strava, so the last write reflects reality in almost every case.
- Deletes and 404s remove the row, and upserts are idempotent.
- In the rare race where an older fetch finishes last, the next event or the catch-up corrects it.

If strict ordering ever matters, put events on a **Cloudflare Queue** (with a batch size of 1) and consume them in order. That's on the free plan with limits; check the current Queues pricing first.

---

## 7. Deploying, step by step

### 7.1 One-time setup

1. **Create a Cloudflare account** at <https://dash.cloudflare.com/sign-up>. You don't need a domain or a card for the free plan.
2. **Install the dependencies** (Wrangler is one of them), and log in:
   ```bash
   npm install
   npx wrangler login          # opens a browser
   npm test && npm run smoke   # optional: the tests, then a check on the real Workers runtime
   ```
3. **Choose your workers.dev subdomain** in the dashboard (Workers & Pages → your account subdomain). Your URL will be `https://weekly-leaderboard.<subdomain>.workers.dev`.
4. **Create the database** close to your friends:
   ```bash
   npx wrangler d1 create leaderboard --location=oc   # oc = Oceania; use the hint nearest your group
   ```
   Copy the `database_id` it prints into `wrangler.jsonc`, replacing the zeros.
5. **Apply the migrations:**
   ```bash
   npm run db:migrate:remote
   ```
6. **Set the secrets:**
   ```bash
   npx wrangler secret put STRAVA_CLIENT_SECRET
   npx wrangler secret put STRAVA_WEBHOOK_VERIFY_TOKEN
   npx wrangler secret put INVITE_CODE         # optional: the first room's code (or use npm run room later)
   npx wrangler secret put VAPID_PRIVATE_KEY   # optional: push notifications, from `npm run vapid`
   ```
7. **Set the vars** in `wrangler.jsonc`: `BASE_URL` (your workers.dev URL, no trailing slash), `STRAVA_CLIENT_ID`, `LEADERBOARD_TZ`, and `VAPID_PUBLIC_KEY` if you set up push.

### 7.2 Strava app

At <https://www.strava.com/settings/api>:

| Field | Value |
|---|---|
| Website | Your workers.dev URL |
| Authorization Callback Domain | `weekly-leaderboard.<subdomain>.workers.dev` (host only) |

### 7.3 Deploy and check

```bash
npm run deploy
curl -s https://weekly-leaderboard.<subdomain>.workers.dev/healthz     # {"ok":true}
npx wrangler tail                                                      # live logs; leave it open
```

### 7.4 Register the webhook (once)

`scripts/webhook.js` reads `BASE_URL` and `STRAVA_CLIENT_ID` from `vars` in `wrangler.jsonc`. The two secrets aren't stored in the repo, so pass them inline. Start the line with a space so most shells keep it out of history:

```bash
 STRAVA_CLIENT_SECRET=... STRAVA_WEBHOOK_VERIFY_TOKEN=... npm run webhook:create
# → {"id":123456}
```

Strava calls `GET /webhook` on the deployed Worker to check the verify token, so deploy first. Put `"STRAVA_SUBSCRIPTION_ID": "123456"` in `wrangler.jsonc`, then run `npm run deploy` again. Any setting can also be passed as an environment variable to override `wrangler.jsonc`.

If you used the webhook with the Ubuntu setup before, delete that subscription first (`STRAVA_CLIENT_SECRET=... npm run webhook:delete`). Strava allows only one per app.

### 7.5 Test, then invite

The same as [Deployment](07-deployment.md) steps 9 to 12: sign in yourself from the Home Screen app, record a short walk, then raise athlete capacity to 10, email Strava, and invite friends.

To make more rooms: `npm run room -- create "Name"` prints the new room's code (see [Deployment](07-deployment.md) step 8). Strava's athlete limit is for the whole app, across all rooms.

### 7.6 Updating later

```bash
npm test && npm run smoke
npm run db:migrate:remote   # only if migrations/ changed
npm run deploy
```

If anything in `public/` changed, bump `CACHE` in `public/sw.js` as before. Wrangler only uploads changed assets.

### 7.7 Rolling back

```bash
npx wrangler deployments list
npx wrangler rollback <version-id>
```

A rollback doesn't undo database migrations. Write migrations that only add things (new tables and columns), so older code still runs.

---

## 7a. Moving existing data from the Ubuntu machine

Only needed if friends already signed in on the self-hosted version. Otherwise skip it, and everyone signs in again.

```bash
# On the Ubuntu machine: dump the data only (the tables already exist in D1)
sqlite3 /opt/weekly-leaderboard/data/leaderboard.db \
  ".headers on" \
  ".mode insert athletes"       "SELECT * FROM athletes;" \
  ".mode insert targets"        "SELECT * FROM targets;" \
  ".mode insert target_votes"   "SELECT * FROM target_votes;" \
  ".mode insert sessions"       "SELECT * FROM sessions;" > export.sql

npx wrangler d1 execute leaderboard --remote --file=export.sql
rm export.sql      # it contains Strava tokens
```

`.headers on` makes each `INSERT` name its columns, so the import still works after `0002` adds `refresh_lock_until`. Import athletes before the tables that reference them, in the order above.

Then:

1. Register the webhook to the new URL (7.4).
2. Stop the Ubuntu service.
3. Let the first catch-up run fill in this week's activities.

**Sessions** only survive if the frontend stays on the same hostname. Moving from `*.ts.net` to `*.workers.dev` is a new hostname, so friends need to:

- add the new URL to their Home Screen
- sign in once, without needing the invite code, because they're returning athletes

Their nicknames, sharing choices and the group target carry over.

---

## 8. Testing

There are three layers. The first two are what `npm test` runs.

| Layer | Command | Runs on | Speed |
|---|---|---|---|
| Unit tests | `npm test` (`time`, `unit`) | Node | Milliseconds |
| End-to-end tests | `npm test` (`e2e`, `targets`) | The Worker in Node, on a D1 shim, against the mock Strava | Under a second |
| Smoke test | `npm run smoke` | **`wrangler dev`**: the real Workers runtime (workerd) and a real local D1, against the mock Strava | About 10 s |

### End-to-end tests (Node host)

```mermaid
flowchart LR
    RUNNER["node --test"] --> E2E["e2e.test.js<br/>targets.test.js"]
    E2E -- "start" --> MOCK["mock-strava.js<br/>on a random port"]
    E2E -- "HTTP with a cookie jar" --> HOST["dev/node-host.js<br/>run_worker_first, public/, _headers"]
    HOST -- "worker.fetch(req, env, ctx)" --> W["src/index.js"]
    W -- "env.DB" --> SHIM[("dev/d1-shim.js<br/>better-sqlite3 in memory,<br/>migrations applied")]
    W -- "STRAVA_OAUTH_BASE / STRAVA_API_BASE" --> MOCK
    E2E -- "seed and inspect rows" --> SHIM
```

- `dev/node-host.js` reads `wrangler.jsonc` and routes as Cloudflare does: paths in `run_worker_first` go to the Worker; otherwise a file in `public/` is served with the `_headers` rules; otherwise the Worker handles it. `ctx.waitUntil` work is tracked, so `host.idle()` waits for webhook processing, and `host.scheduled(cron)` runs a cron.
- `dev/d1-shim.js` implements the parts of the D1 API the code uses (`prepare().bind().first/all/run`, and `batch()` as one transaction) over `better-sqlite3`, and applies `migrations/` in order. It rejects `undefined` binds and more than 100 parameters, as D1 does.
- `ctx.services()` builds a separate services object, as a separate invocation would. The refresh-lock test runs three of them at once and checks Strava saw exactly **one** refresh.

Tests that exist because of Workers:

- **Refresh lease:** three concurrent invocations, one refresh. A stale lease is taken over.
- **Budgeted catch-up:** more athletes than fit in one run. The first run stays within 35 calls and leaves some for later. Further runs sync everyone except the athlete whose tokens are broken.
- **Static files:** `_headers` values (`Cache-Control: no-cache`, CSP) on `/`, `/app.js` and others. `/_headers` itself isn't served.
- **Over-size body:** 11 kB to `/api/me` returns 413.
- **Target races:** a decline and an agree at the same time; the database never holds two pending targets.
- **Config:** `wrangler.jsonc` has the routes, binding and crons the code expects, and no secrets in `vars`.

### Smoke test (real runtime)

`npm run smoke` applies the migrations to a temporary local D1, starts `wrangler dev --test-scheduled` with the mock Strava's URLs as vars, and checks: static files and `_headers`, Worker headers, webhook verification, sign-in, onboarding, the board, a webhook event processed through `waitUntil`, a target, both crons via `/__scheduled`, and disconnect. It touches nothing on Cloudflare. Run it before deploying: it catches things only workerd enforces (for example, the "only the default export" rule in section 5).

### By hand

```bash
cp .dev.vars.example .dev.vars        # fill in a real Strava app to sign in for real
npm run db:migrate:local
npm run dev                           # http://localhost:8787 on workerd, with a local D1
npm run demo                          # or: made-up friends and a fake Strava, no accounts needed
```

---

## 9. Why not split frontend and backend

Workers serves both from one hostname at no extra cost. Splitting them (say, the frontend on Pages and the API on a separate Worker hostname) would make the `sid` cookie third-party to the page. iOS Safari blocks that, and sign-in breaks. If you ever do need separate projects, route `/api/*`, `/auth/*` and `/webhook` on the frontend's hostname to the Worker, so the browser still sees one origin.

---

## 10. Security and privacy changes

| Topic | Ubuntu | Workers |
|---|---|---|
| Where tokens live | SQLite file on your disk (`chmod 600`) | D1, encrypted at rest by Cloudflare |
| Who can reach the server | Only via the tunnel (bound to `127.0.0.1`) | Public HTTPS. The same route-level checks apply: invite code, session, subscription id. |
| Secrets | `.env` | Worker secrets (encrypted, not readable back from the dashboard) |
| Backups | Your files, 7 days | Time Travel: 7 days on Free, which matches Strava's 7-day rule. `wrangler d1 export` gives a file if you want one; treat it like the old backups (contains tokens, delete it after 7 days). |
| Logs | `journalctl` on your machine | Cloudflare dashboard (Workers Logs). Still never log tokens, codes or cookies. |
| Third party holding the data | None | Cloudflare (a data processor). Mention it in your email to Strava and in the Settings privacy note ("Stored on Cloudflare"). |

Update the privacy note in Settings and [Security and privacy](08-security-and-privacy.md) to say where data is hosted.

---

## 11. Risks and trade-offs

| Risk | Impact | Mitigation |
|---|---|---|
| Free plan limits change | Requests start failing | At this app's size, usage is far below every limit. Workers Paid is $5 a month if needed. |
| 50-subrequest cap | A big catch-up run fails | Budgeted `reconcileSome()`; one athlete's failure doesn't stop the rest |
| 10 ms CPU | An unusually large week (hundreds of activities) parses slowly | The real cost is in I/O, which isn't counted. Watch for "exceeded CPU" in logs. |
| Concurrent webhook events | A stale write in a rare race | Handlers fetch current state, plus the catch-up. Queues if ordering ever matters. |
| `workers.dev` hostname | Some networks filter it; it's long | Add a custom domain later (needs a domain on Cloudflare). It changes the hostname, so re-register the Strava callback domain and webhook. |
| Vendor lock-in | Moving back takes work | The Node version is kept as a backup archive. Most logic modules are shared. |

---

## 12. Checklist

### Done in the code
- [x] `wrangler.jsonc`, `public/_headers`, `.dev.vars.example`
- [x] `migrations/0001_init.sql` and `0002_worker_state.sql`
- [x] `src/index.js` (`fetch`, `scheduled`), `src/jobs.js`, `src/services.js`
- [x] `src/app.js` on Hono: headers, JSON guard, body size, sessions, every route; `/healthz` checks D1
- [x] `strava.js`: D1 refresh lease, `app_state` 429 backoff
- [x] `sync.js`: batch-replace the week, `reconcileSome({ budget })`
- [x] `targets.js`: reads first, then conditional writes, 409 on lost races
- [x] Invite lockout on `invite_failures`; webhook replies 200, then `ctx.waitUntil(handleEvent)`
- [x] Tests on the Node host and D1 shim, plus `npm run smoke` on workerd
- [x] Settings privacy note says the data is on Cloudflare

### P5: Go live (yours to do)
- [ ] `npx wrangler login`, `npx wrangler d1 create leaderboard --location=…`, `database_id` into `wrangler.jsonc`
- [ ] `npm run db:migrate:remote`, the three `wrangler secret put`, the vars in `wrangler.jsonc`
- [ ] `npm run deploy`, `/healthz` OK
- [ ] Strava callback domain set to the workers.dev host
- [ ] Webhook registered, `STRAVA_SUBSCRIPTION_ID` set, deploy again
- [ ] Sign in from your own iPhone and record a walk
- [ ] Move data (if needed), stop the Ubuntu service, delete the old webhook

---

## References

- [Workers limits](https://developers.cloudflare.com/workers/platform/limits) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits)
- [Static assets](https://developers.cloudflare.com/workers/static-assets/) and [routing with `run_worker_first`](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/)
- [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)
- [Hono on Cloudflare Workers](https://hono.dev/docs/getting-started/cloudflare-workers)
