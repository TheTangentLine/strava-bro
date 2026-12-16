# 10. Build plan

> **Historical.** This is the plan the first (self-hosted Node) version was built from. The backend has since moved to Cloudflare Workers + D1; the checklist for that move, and what's left to go live, is in [Cloudflare Workers + D1, section 12](11-cloudflare-workers.md#12-checklist).

Build it in this order. Each milestone ends with something you can run and check.

```mermaid
flowchart TB
    M0["M0 Setup<br/>Strava app, tunnel, repo"] --> M1["M1 Backend skeleton<br/>config, SQLite, healthz"]
    M1 --> M2["M2 Sign in with Strava<br/>OAuth, sessions, pending logins"]
    M2 --> M3["M3 Sync and leaderboard API"]
    M3 --> M4["M4 Webhooks"]
    M2 --> M5["M5 Frontend screens"]
    M3 --> M5
    M5 --> M6["M6 Home Screen polish<br/>manifest, service worker, icons"]
    M4 --> M7["M7 Hardening<br/>headers, purge, catch-up, revoke"]
    M6 --> M7
    M7 --> M8["M8 Deploy and invite friends"]
```

## M0: Setup

- [ ] Create the Strava API application (name without "Strava").
- [ ] Set up Tailscale Funnel or Cloudflare Tunnel, and note the public host.
- [ ] Set Strava's Authorization Callback Domain to that host. Use `localhost` for development.
- [ ] Upgrade athlete capacity to 10 in the Strava API dashboard.
- [ ] `git init`, `npm init`, set `"type": "module"`, add `express` and `better-sqlite3`.
- [ ] Create `.env.example` and `.gitignore` (`.env`, `data/`, `backups/`, `node_modules/`).
- [ ] Download the Strava button and logo assets into `public/brand/`.

**Done when:** `node -v` is 22 or newer and the tunnel URL reaches *something*.

## M1: Backend skeleton

- [ ] `config.js` that fails fast on missing settings
- [ ] `time.js` with `currentWeek()`, plus unit tests (including the DST case)
- [ ] `db.js` with the schema from [Data model](05-data-model.md)
- [ ] `app.js` with security headers, cookie parsing and `GET /healthz`
- [ ] `server.js` listening on `127.0.0.1:3000`

**Done when:** `npm start`, then `curl localhost:3000/healthz` returns `{"ok":true}` and `data/leaderboard.db` exists.

## M2: Sign in with Strava

- [ ] `strava.js`: `authorizeUrl`, `exchangeCode`, `accessToken` (with refresh and one shared refresh per athlete), `revokeToken`
- [ ] `POST /auth/start` with the invite-code check and lockout
- [ ] `GET /auth/callback` with every branch from [Backend API](04-backend-api.md#get-authcallback)
- [ ] `GET /auth/status`
- [ ] Sessions (`sid`), plus `GET /api/me`, `POST /api/me` and `POST /api/logout`
- [ ] The mock Strava server and e2e tests 3–9

**Done when:** you can sign in on your own phone through the tunnel and `/api/me` returns your nickname.

## M3: Sync and leaderboard API

- [ ] `listActivitiesAfter`, `toActivityRow`, `syncAthlete` (replace the week in one transaction)
- [ ] Call `syncAthlete` from the callback
- [ ] `leaderboard.js`: totals query, sport filters, `key` hashing, rules for not sharing
- [ ] `GET /api/leaderboard` and `POST /api/sync` (60 s cooldown)
- [ ] E2E tests 10, 11, 17, 18

**Done when:** after signing in, `/api/leaderboard` shows your real activities from this week.

## M4: Webhooks

- [ ] `GET /webhook` subscription check
- [ ] `POST /webhook`: reply 200 first, then queue the event and `handleEvent`
- [ ] Event rules: create, update, delete, privacy, deauth
- [ ] `scripts/webhook.js` with `create`, `view`, `delete`
- [ ] Register the subscription and set `STRAVA_SUBSCRIPTION_ID`
- [ ] E2E tests 1, 2, 12–16

**Done when:** a new activity on Strava shows up in `/api/leaderboard` within a minute, without pressing Refresh.

## M5: Frontend screens

- [ ] `index.html`, `styles.css`, `app.js` with the `h()` helper and the `api()` wrapper
- [ ] Join (invite code and official Connect button)
- [ ] Connecting (polling `/auth/status`)
- [ ] Onboarding (nickname and opt-in, off by default)
- [ ] Leaderboard (metric tabs, sport chips, ranked rows with bars, gap line, your activities with "View on Strava", footer with "Powered by Strava")
- [ ] Settings (edit, sign out, disconnect with confirm, privacy note)
- [ ] Error and offline state with Retry

**Done when:** you can do the whole journey in desktop Safari or Chrome at iPhone size.

## M6: Home Screen polish

- [ ] `manifest.webmanifest` and icons (your own design, nothing from Strava's logo)
- [ ] `apple-touch-icon.png` at 180 × 180, no transparency
- [ ] iOS meta tags and safe-area padding
- [ ] `sw.js` (network-first app shell, never caching `/api` or `/auth`)
- [ ] Install hint for iOS Safari when not standalone

**Done when:** on your iPhone, Add to Home Screen gives a proper icon and it opens full screen.

## M7: Hardening

- [ ] CSP and other headers, JSON-only POSTs, 10 kB body limit
- [ ] `purge()` every 15 min, and `reconcileAll()` every 6 h and at startup
- [ ] `/api/disconnect` with `/oauth/revoke`
- [ ] Log rate-limit headers, and warn above 80%
- [ ] Clean shutdown on `SIGTERM`
- [ ] E2E tests 19–22, and the full test suite passes

## M8: Deploy and invite

- [ ] systemd unit, `enable --now`
- [ ] Turn off sleep on the machine
- [ ] Nightly backup cron (keep 7 days)
- [ ] **Email developers@strava.com** describing the opt-in, totals-only leaderboard for 6 friends, and wait for a yes
- [ ] Send friends the URL, invite code and install steps
- [ ] Run the [manual iPhone checklist](09-testing.md#manual-checklist-on-real-iphones) on an iPhone 13 and an iPhone 17

## Later ideas

| Idea | Notes |
|------|-------|
| Push notification "Sam just overtook you" | Web Push works on iOS 16.4+ Home Screen apps. Needs VAPID keys, the `web-push` package, a subscriptions table and a permission prompt from a tap. |
| Weekly challenges or custom points | For example 1 point per km run and 1 per 3 km ridden. Compute from the same weekly rows. |
| "Last week's winner" banner | Careful: anything derived from Strava data is still covered by the 7-day rule. Store only the winner's nickname, and drop it after 7 days. |
| Streaks | Same caution: you'd need history longer than 7 days, so probably not with Strava data. |
| More than 10 people | Requires Strava's review, and makes the sharing question more important to settle first. |
