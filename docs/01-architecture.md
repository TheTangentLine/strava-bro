# 1. Architecture

## Goals and constraints

| Constraint | What it means for the design |
|------------|------------------------------|
| 6 friends, all on iPhone (13 and 17) | One frontend target: Safari on iOS. |
| Free | No Apple Developer Program, so no native app. A web app on the Home Screen instead. |
| Developing on Ubuntu, no Mac | Web stack only. Nothing that needs Xcode. |
| Free hosting | Cloudflare Workers + D1 on the free plan: public HTTPS, always on, no server to run. See [Cloudflare Workers + D1](11-cloudflare-workers.md). |
| Strava API terms | Opt-in sharing, weekly totals only, 7-day cache limit, official branding. |
| Strava rate limits | Webhooks instead of polling. Opening the leaderboard never calls Strava. |

## System context

```mermaid
flowchart LR
    subgraph Phones["Friends' iPhones"]
        PWA["Home Screen web app<br/>HTML, CSS, JS, service worker"]
    end

    subgraph CF["Cloudflare (free plan)"]
        ASSETS["Static assets<br/>public/ with _headers"]
        W["Worker<br/>src/index.js (Hono)<br/>/api, /auth, /webhook, /healthz"]
        CRON["Cron Triggers<br/>purge and catch-up every 15 min"]
        DB[("D1<br/>SQLite, managed")]
    end

    subgraph Strava["Strava"]
        OAUTH["OAuth<br/>/oauth/authorize, /oauth/token, /oauth/revoke"]
        API["REST API<br/>/api/v3/athlete/activities, /api/v3/activities/{id}"]
        HOOK["Webhook sender"]
    end

    PWA <-- "HTTPS, one origin<br/>weekly-leaderboard.<sub>.workers.dev" --> ASSETS
    PWA <-- "HTTPS, JSON" --> W
    W <--> DB
    CRON --> W
    PWA -. "approval page" .-> OAUTH
    W -- "exchange code, refresh, revoke" --> OAUTH
    W -- "fetch activities" --> API
    HOOK -- "POST /webhook" --> W
```

## Components

| Component | Responsibility | Talks to |
|-----------|----------------|----------|
| **Home Screen web app** | Sign-in, choosing a nickname and opting in, showing the leaderboard and your own activities, settings | Backend only (plus the Strava approval page during sign-in) |
| **Static assets** | Serves `public/` from Cloudflare's edge, with headers from `public/_headers` | Phones |
| **Worker (backend)** | OAuth, sessions, the leaderboard API, webhook receiver, sync, purge and catch-up jobs | D1, Strava |
| **D1** | Tokens, nicknames, opt-in flags, this week's activities, sessions, the group target | Worker |
| **Strava** | Identity, activity data, change notifications | Worker, phones (approval page only) |

The phone never sees a Strava token. All Strava calls go through the Worker, so the client secret and the friends' tokens stay server-side.

## Backend modules

```mermaid
flowchart TB
    INDEX["index.js<br/>export default { fetch, scheduled }"] --> APPJS["app.js<br/>Hono routes and middleware"]
    INDEX --> JOBS["jobs.js<br/>cron: purge, budgeted catch-up"]
    APPJS --> SVC["services.js<br/>per-invocation wiring and budget"]
    JOBS --> SVC
    APPJS --> AUTH["auth routes<br/>/auth/start, /auth/callback, /auth/status"]
    APPJS --> APIR["app API<br/>/api/me, /api/rooms, /api/leaderboard, /api/target, /api/sync, /api/logout, /api/disconnect"]
    APPJS --> WH["webhook routes<br/>GET and POST /webhook"]

    AUTH --> STRAVA["strava.js<br/>OAuth, token refresh lease, API calls"]
    AUTH --> SYNC
    APIR --> ROOMS["rooms.js<br/>codes, join, leave, current room"]
    ROOMS --> DBM
    APIR --> LB["leaderboard.js<br/>totals, sport filters"]
    APIR --> TG["targets.js<br/>group target"]
    APIR --> SYNC["sync.js<br/>full sync, webhook events, purge, catch-up"]
    WH --> SYNC
    SYNC --> STRAVA
    SYNC --> TIME["time.js<br/>week boundaries in your time zone"]
    LB --> DBM
    TG --> DBM
    SYNC --> DBM["db.js<br/>D1 helper, counts subrequests"]
    STRAVA --> DBM
    SVC --> CONFIG["config.js<br/>reads env, validates"]
```

Static files never reach this code: Cloudflare serves `public/` directly, and only `/api/*`, `/auth/*`, `/webhook` and `/healthz` run the Worker first.

| Module | Key functions |
|--------|---------------|
| `index.js` | The Worker entry: `fetch` to the Hono app, `scheduled` to `runScheduled()`. Exports nothing else. |
| `jobs.js` | `runScheduled(cron, env)`: closes the week, purges, then runs the catch-up |
| `services.js` | `createServices(env)`: config, logger, db, strava, sync and targets for one invocation |
| `config.js` | `loadConfig(env)` and `configFor(env)`: fail fast on missing values, validate the time zone; `makeLog(level)` |
| `time.js` | `localWeek(ms)`: the Monday to Monday around a wall-clock time, plus time zone offsets |
| `week.js` | `weeks.current()`: the open week, which closes when Sunday is over for the person furthest behind, and the SQL that places an activity by its own clock |
| `db.js` | `createDb(env.DB, budget)`: `one`, `all`, `run`, `stmt`, `batch` over D1. The schema is in `migrations/` (see [Data model](05-data-model.md)) |
| `strava.js` | `authorizeUrl(state)`, `exchangeCode(code)`, `accessToken(athleteId)` (refreshes under a D1 lease), `listActivitiesAfter()`, `getActivity()`, `revokeToken()` |
| `sync.js` | `syncAthlete(id)`, `handleEvent(webhookEvent)`, `purge()`, `reconcileSome({ budget })` |
| `rooms.js` | `createRoom()`, `ensureBootstrapRoom()` (gives `INVITE_CODE` to the first room), `roomByCode()`, `joinRoom()`, `leaveRoom()`, `currentMembership()`, `roomsOf()`, `newRoomCode()` |
| `leaderboard.js` | `buildLeaderboard(db, { week, sport, viewerId, roomId })`, `listMembers()`, `memberActivities()`, `sportFilter(sport)` |
| `targets.js` | The group target of one room: `state(viewerId, roomId)`, `propose()`, `vote()`, `withdraw()`. Activates a proposal once more than half of that room's sharing members agree. |
| `app.js` | Hono app: security headers, cookies, JSON guard, body limits, all routes |

## Repository layout

See [Cloudflare Workers + D1, section 3](11-cloudflare-workers.md#3-repository-layout).

## Tech choices

| Choice | Why |
|--------|-----|
| **Web app, not native** | Free, works on any iPhone, needs no Mac. iOS supports Home Screen web apps, including push notifications on iOS 16.4 and later. |
| **Plain HTML, CSS and JS, no framework** | Five screens don't need a build step. You edit a file and refresh. |
| **Cloudflare Workers with Hono** | Free, always on, HTTPS built in. Hono is a small Express-like router made for Workers. Node 22+ is only needed on your machine, for tools and tests. |
| **D1 (managed SQLite)** | The same SQL as a local SQLite file, with 7-day point-in-time restore. Plenty for 6 users. |
| **Webhooks plus a light catch-up** | Strava pushes changes, so you don't poll. A budgeted catch-up every 15 minutes covers any missed events. |
| **Static assets on the same origin** | The web app and the API share one hostname, so the session cookie is first-party (iOS Safari blocks third-party cookies). |

## Key design decisions

1. **Weekly leaderboard only.** Strava data can't be cached for more than 7 days, and a Monday-to-Sunday board fits inside that. All-time totals would mean keeping data longer.
2. **Opt-in sharing, off by default.** A friend who connects but doesn't opt in sees only their own numbers, and nobody else sees theirs.
3. **Nicknames instead of Strava names and photos.** Each person types the name shown on the board. Strava profile photos aren't used at all.
4. **Minimal fields.** Store only runs and walks: sport type, start time, distance, moving time and name. Rides and other sports aren't stored. Name is only shown to the activity's owner. No maps, routes, heart rate or power.
5. **Totals only to others, unless both opt in.** Friends see each other's weekly sums. Individual activities are the owner's, unless two people have both turned on "Show my activities to the group": then each can see the other's runs and walks (stats only, never titles) from the People screen.
6. **A sign-in that survives the iPhone cookie split.** Home Screen web apps keep cookies separate from Safari, so sign-in uses a pending login that the app collects by polling. See [Flows](02-flows.md#1-a-friend-joins).
7. **Rooms with codes.** One app holds several rooms, each with its own code, board, target and winners. Only people with a room's code can get in, and only the owner creates rooms (`npm run room`). One Strava account can be in several rooms, with its own name and sharing choices in each; activities are stored once and count in every room. Strava's athlete cap (for the whole app) is a second limit.
8. **A group target everyone agrees to.** One weekly goal each. Anyone sharing can propose one; it starts only when everyone sharing has agreed, and one decline cancels it.
9. **No server to run.** The backend is a Cloudflare Worker: requests and crons each run briefly, with no shared memory between them. State that the old Node server kept in memory (the token refresh lock, the invite lockout, Strava's 429 backoff) lives in D1. See [Cloudflare Workers + D1](11-cloudflare-workers.md).
