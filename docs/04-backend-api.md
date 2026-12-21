# 4. Backend API

All routes are served by one Cloudflare Worker (a Hono app, `src/app.js`) on the same hostname as the web app. Cloudflare serves the static files itself, and runs the Worker first only for `/api/*`, `/auth/*`, `/webhook` and `/healthz` (see [Cloudflare Workers + D1](11-cloudflare-workers.md)). Responses are JSON unless noted. Errors look like this:

```json
{ "error": "Human-readable message" }
```

## Middleware order

```mermaid
flowchart LR
    IN["Request"] --> H["Security headers<br/>CSP, nosniff, referrer policy"]
    H --> C["Parse cookies"]
    C --> J["JSON body parser<br/>/api and /auth/start, 10 kB max"]
    J --> R{"Route"}
    R --> G1["requireJson<br/>POSTs only, else 415"]
    G1 --> G2["requireUser<br/>valid sid cookie, else 401"]
    G2 --> HANDLER["Handler"]
    R --> W["/webhook<br/>own JSON parser, no session"]
    R --> S["Static files<br/>public/"]
```

## Route summary

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| `POST` | `/auth/start` | none | Begin Strava sign-in, returns the authorize URL |
| `GET` | `/auth/callback` | none | Strava redirects here. Returns HTML. |
| `GET` | `/auth/status` | `pl` cookie | The app polls this to collect its session |
| `GET` | `/api/me` | session | Current user's profile, current room and rooms |
| `POST` | `/api/me` | session | Set nickname and sharing in the current room |
| `POST` | `/api/rooms/select` | session | Open another of your rooms on this device |
| `POST` | `/api/rooms/join` | session | Join a room with its code |
| `POST` | `/api/rooms/rename` | session | Rename the current room (anyone in it) |
| `POST` | `/api/rooms/leave` | session | Leave a room (not your last one) |
| `GET` | `/api/leaderboard` | session | This week's board |
| `POST` | `/api/sync` | session | Manual refresh (once a minute) |
| `GET` | `/api/target` | session | The group target and any pending proposal |
| `POST` | `/api/target` | session | Propose a target (replaces a pending one) |
| `POST` | `/api/target/vote` | session | Agree to or decline the pending proposal |
| `POST` | `/api/target/withdraw` | session | Withdraw your pending proposal |
| `GET` | `/api/history` | session | Every closed week's winner, and the all-time tally of wins |
| `GET` | `/api/members` | session | Everyone in the group: names, sharing, joined date |
| `GET` | `/api/members/:key/activities` | session | One person's runs and walks this week, if you both share activities |
| `GET` | `/api/awards` | session | Every award: when you earned it, and who else here has it |
| `POST` | `/api/awards/seen` | session | Mark awards as looked at, which clears the red number |
| `GET` | `/api/push` | session | Whether push is set up, the VAPID public key, and your device count |
| `POST` | `/api/push/subscribe` | session | Save this device's push subscription |
| `POST` | `/api/push/unsubscribe` | session | Remove a push subscription |
| `POST` | `/api/push/test` | session | Send yourself a test notification |
| `POST` | `/api/logout` | session | End this device's session |
| `POST` | `/api/disconnect` | session | Revoke Strava access and delete all data |
| `GET` | `/webhook` | verify token | Strava subscription check |
| `POST` | `/webhook` | subscription id | Strava events |
| `GET` | `/healthz` | none | `{ "ok": true }` for monitoring |
| `GET` | `/*` | none | Static files from `public/` |

## Cookies

| Cookie | Holds | Lifetime | Flags |
|--------|-------|----------|-------|
| `sid` | Random 32-byte session token (stored hashed in the DB) | 180 days | `HttpOnly; SameSite=Lax; Secure; Path=/` |
| `pl` | Random 32-byte "claim" for a sign-in in progress | 15 minutes | `HttpOnly; SameSite=Lax; Secure; Path=/` |

`Secure` is set when `BASE_URL` starts with `https://`, so local `http://localhost` development still works.

---

## Sign-in routes

### `POST /auth/start`

Request (`Content-Type: application/json`):

```json
{ "inviteCode": "k7mqtz" }
```

`inviteCode` is the **room code** (the field kept its old name). It's optional for a returning user: without one they open the room they joined last. With one, they join that room too (if they aren't in it). Matching is case-insensitive.

| Status | Body | When |
|--------|------|------|
| 200 | `{ "url": "https://www.strava.com/oauth/authorize?client_id=…&redirect_uri=…%2Fauth%2Fcallback&response_type=code&approval_prompt=auto&scope=activity%3Aread&state=…" }` plus `Set-Cookie: pl=…` | OK |
| 403 | `{ "error": "That room code isn't right." }` | Wrong code |
| 415 | `{ "error": "Expected JSON" }` | Not JSON |
| 429 | `{ "error": "Too many wrong room codes. Try again in an hour." }` | 20 wrong codes in the last hour |

Steps: create `state` and `claim` (random 32 bytes each, base64url). Store `sha256(state)`, `sha256(claim)`, `invited`, the room's id and `created_at` in `pending_logins`. Set the `pl` cookie to `claim`.

### `GET /auth/callback`

Query from Strava: `code`, `state`, `scope`, or `error=access_denied`.

Returns **HTML** (a small page using `/styles.css`) or a redirect:

| Result | Response |
|--------|----------|
| `error` present | 400 page "Connection cancelled" |
| Missing `code` or `state` | 400 page "Something went wrong" |
| Unknown or expired (> 15 min) `state` | 400 page "Link expired" |
| Pending login already completed | 200 page "You're connected" |
| `scope` lacks `activity:read` and `activity:read_all` | 400 page "Activity access needed" |
| Token exchange fails | 502 page "Strava didn't respond" |
| New athlete and `invited = 0` | Revoke the token, then 403 page "Room code needed" |
| OK, and the `pl` cookie matches | Save tokens, sync the week, start a session, `303 Location: /` |
| OK, no matching `pl` cookie | Save tokens, sync the week, mark pending as done, 200 page "You're connected, switch back to the app" |

Default nickname on first sign-in: Strava `firstname` plus last initial, at most 24 characters ("Sam K.").

### `GET /auth/status`

Uses the `pl` cookie. Always `Cache-Control: no-store`.

| Body | Meaning |
|------|---------|
| `{ "status": "none" }` | No `pl` cookie |
| `{ "status": "pending" }` | Waiting for the callback |
| `{ "status": "done" }` | Session created (`Set-Cookie: sid`), `pl` cleared, pending row deleted |
| `{ "status": "expired" }` | Too old or unknown. `pl` cleared. |

---

## App routes

All need a valid `sid`. Without one: `401 { "error": "Not signed in" }`.

### `GET /api/me`

```json
{
  "nickname": "Sam K.",
  "shareOptIn": true,
  "shareActivities": false,
  "onboarded": true,
  "lastSyncAt": "2026-12-16T07:12:03.000Z",
  "room": { "id": 1, "name": "Weekend crew", "code": "k7mqtz" },
  "rooms": [
    { "id": 1, "name": "Weekend crew", "current": true },
    { "id": 2, "name": "Work crew", "current": false }
  ]
}
```

`nickname`, the sharing choices and `onboarded` are for the current room: each room has its own. The current room is kept per device (in the session); without one, it's the room you joined last. `room` is `null` (and `rooms` empty) if you're in no room. Then every room-scoped route answers `409 { "error": "Join a room first.", "code": "no-room" }` and the app opens the Rooms screen.

### Rooms

- `POST /api/rooms/select` `{ "id": 2 }`: opens that room on this device. `404` if you're not in it.
- `POST /api/rooms/join` `{ "code": "k7mqtz" }`: joins the room (your Strava name to start, not onboarded, not sharing) and opens it. Joining a room you're in just opens it. Wrong codes count toward the same lockout as `/auth/start` (`403`, then `429`).
- `POST /api/rooms/rename` `{ "name": "No sweat no life" }`: renames the current room. Anyone who has picked their name in the room can (`403` before that). Trimmed, spaces collapsed, cut to 40 characters; empty gives `400`.
- `POST /api/rooms/leave` `{ "id": 2 }`: removes you from the room, with your votes, results and winners rows there. `409` if it's your only room (use Disconnect instead).

Each returns the same shape as `GET /api/me`. Rooms are created only by the owner, with `npm run room` (see [Deployment](07-deployment.md)).

### `POST /api/me`

```json
{ "nickname": "Sam", "shareOptIn": true }
```

- `nickname` is trimmed, inner whitespace is collapsed, and it must be 1 to 24 characters. Otherwise `400 { "error": "Pick a name between 1 and 24 characters." }`
- `shareOptIn` must be exactly `true` to opt in. Anything else means not sharing.
- Saved for the current room only, and sets `onboarded = 1` there. The nickname also becomes your default name for rooms you join later. Returns the same shape as `GET /api/me`.

### `GET /api/leaderboard?sport=all`

`sport`: `all` (default, runs and walks together), `run`, `walk`. Unknown values fall back to `all`.

```json
{
  "week": {
    "start": "2026-12-14T00:00:00.000Z",
    "end": "2026-12-21T00:00:00.000Z",
    "timeZone": "UTC",
    "closesAt": "2026-12-20T17:00:00.000Z"
  },
  "sport": "all",
  "sharing": true,
  "me": {
    "key": "3f9a1c0b7e21",
    "nickname": "Sam K.",
    "distance": 42310.5,
    "movingTime": 15420,
    "activities": 4,
    "streak": 3
  },
  "entries": [
    {
      "key": "3f9a1c0b7e21",
      "nickname": "Sam K.",
      "isYou": true,
      "distance": 42310.5,
      "movingTime": 15420,
      "activities": 4
    },
    {
      "key": "b81d02ff4a90",
      "nickname": "Alex T.",
      "isYou": false,
      "distance": 20400.0,
      "movingTime": 7300,
      "activities": 2
    }
  ],
  "myActivities": [
    {
      "id": "16290543210",
      "name": "Morning Run",
      "sportType": "Run",
      "startDate": "2026-12-15T20:30:00.000Z",
      "distance": 8210.0,
      "movingTime": 2640,
      "elevation": 45,
      "sweat": 18.84,
      "tooFast": false,
      "url": "https://www.strava.com/activities/16290543210"
    }
  ],
  "lastSyncAt": "2026-12-16T07:12:03.000Z",
  "recap": {
    "week": { "start": "2026-12-07T00:00:00.000Z", "end": "2026-12-14T00:00:00.000Z", "timeZone": "UTC" },
    "target": { "sweat": 30 },
    "members": 5,
    "reached": 3,
    "winners": [{ "key": "3f9a1c0b7e21", "nickname": "Sam K.", "isYou": true, "sweat": 41.2, "distance": 27400 }],
    "you": { "distance": 27400, "movingTime": 9120, "sweat": 61.2, "activities": 3, "rank": 1, "hit": true }
  }
}
```

`week.start`, `week.end` and each activity's `startDate` are wall-clock times written as if they were UTC, so format them as UTC: they mean the same on everyone's own clock. `week.closesAt` is the real moment the week closes for everyone. `nextWeekActivities` counts your own runs and walks from after your Sunday, which show up when the next week opens.

Each entry (and `me`) also has `sweat`, the week's Sweat for the chosen sport ([SWEAT.md](../SWEAT.md): `12·D²/T·(1 + H/(200·D))` per activity, D km, T minutes, H metres climbed; 0 for an activity averaging over 25 km/h), `runDistance` and `walkDistance`, and `streak` (weeks in a row on target). `recap` is last week's result, or `null` once it's more than 2 days old. `winners` and the counts only include people who shared that week and still share; `you.rank` is `null` if you didn't share.

Rules:

- Units: metres and seconds.
- Only runs and walks count. Other sport types are never stored.
- `entries` lists everyone with `share_opt_in = 1`, including people with zero this week. It's **empty when the viewer isn't sharing**.
- `key` is `sha256("athlete:" + id)` cut to 12 hex characters. It's stable, but it isn't the Strava athlete ID, which is never sent to other users.
- `myActivities` is the viewer's own activities only, newest first, filtered by `sport`.
- The client does the sorting, so switching metrics doesn't need a request.
- Activity IDs are sent as strings, because Strava IDs can be larger than JavaScript can represent exactly as numbers.

Sport groups:

| `sport` | Strava `sport_type` values |
|---------|----------------------------|
| `run` | `Run`, `TrailRun`, `VirtualRun` |
| `walk` | `Walk`, `Hike` |
| `all` | Both lists |

### Group target

A number of Sweat per person per week, the same for everyone ("30 Sweat"), from runs and walks together. It takes effect once **more than half** of the people sharing agree. People who don't share can see the active target but can't propose or vote.

- At most one active target and one pending proposal. Proposing again replaces the pending proposal. The active target stays until a new one is agreed. It carries over from week to week.
- The proposer agrees automatically. Everyone else votes agree or decline, and can change their vote while it's pending. It goes live at `floor(n / 2) + 1` agrees out of `n` people sharing, and is dropped once declines make that impossible. Only the proposer can withdraw it (anyone can, if the proposer has left).
- Votes are counted against whoever shares right now, so the majority moves as people start or stop sharing.
- Progress always counts the week's runs and walks, whatever sport filter is on.
- Migration 0006 turned any km target into 30 Sweat (SWEAT.md's suggested goal) and dropped pending km proposals.

`POST /api/target` body: `{ "sweat": 30 }` (a number from 1 to 500, rounded to a whole number).

`POST /api/target/vote` body: `{ "id": 2, "vote": "agree" }` or `"decline"`. `POST /api/target/withdraw` body: `{ "id": 2 }`.

Every target route returns the state below. `GET /api/leaderboard` includes it as `target`, with progress fields added to `active`.

```json
{
  "active": {
    "sweat": 30, "agreedAt": "2026-12-14T12:19:42.541Z",
    "you": { "sweat": 39.4, "run": 13600, "walk": 7700 }, "members": 6, "reached": 2, "reachedKeys": ["3f9a1c0b7e21", "b81d02ff4a90"]
  },
  "pending": {
    "id": 2, "sweat": 40,
    "proposedBy": "Sam K.", "proposedByYou": false, "canWithdraw": false,
    "proposedAt": "2026-12-16T11:19:42.541Z", "yourVote": null,
    "agrees": 2, "declines": 1, "needed": 4, "members": 6,
    "votes": [{ "key": "b81d02ff4a90", "nickname": "Sam K.", "isYou": false, "vote": "agree" }]
  }
}
```

| Status | When |
|--------|------|
| 400 | No Sweat value, or one out of range |
| 403 | Not sharing, or withdrawing someone else's proposal |
| 409 | The proposal you voted on was replaced, withdrawn or already decided, or you proposed the current target |

### `POST /api/sync`

Body `{}`. Runs a full sync of this week for the caller.

| Status | Body |
|--------|------|
| 200 | `{ "ok": true, "activities": 4 }` |
| 429 | `{ "error": "Already up to date.", "retryAfter": 42 }` (synced in the last 60 s) |
| 502 | `{ "error": "Couldn't reach Strava. Try again in a bit." }` |

### `GET /api/history`

```json
{
  "sharing": true,
  "weeks": [
    {
      "start": "2026-12-06T14:00:00.000Z", "end": "2026-12-13T14:00:00.000Z",
      "winners": [{ "key": "25dc6f14d4be", "nickname": "Sam K.", "isYou": false }],
      "hadWinner": true, "members": 5, "reached": 3,
      "you": { "won": false, "hit": true }
    }
  ],
  "tally": [{ "key": "25dc6f14d4be", "nickname": "Sam K.", "isYou": false, "rank": 1, "wins": 4, "hits": 7, "weeks": 8 }]
}
```

- `weeks` is newest first. `reached` is `null` for a week with no target. `you` is `null` if you didn't share that week.
- Only people sharing now are named, in `winners` and `tally`. `hadWinner` tells a week nobody ran apart from one whose winner stopped sharing.
- If you don't share: `{ "sharing": false, "weeks": [], "tally": [] }`.

### `GET /api/members`

```json
{
  "sharing": true,
  "members": [
    { "key": "3f9a1c0b7e21", "nickname": "Kha", "isYou": true, "sharing": true, "joinedAt": "2026-12-14T09:12:00.000Z", "streak": 2 },
    { "key": "b81d02ff4a90", "nickname": "Duy", "isYou": false, "sharing": false, "joinedAt": "2026-12-15T11:40:00.000Z", "streak": null }
  ]
}
```

- Everyone who has finished onboarding, plus you. No totals.
- `room` (`{ id, name }`) and `inviteCode`: the current room and its code, so members can bring in a friend. Only members of the room get it.
- `renamedBy`: `{ nickname, isYou, at }` for whoever last renamed the room in the app, or `null` (never renamed there, or they've left).
- Everything here (and on the board, target, Winners and activities routes) is for the current room only. A key from another room gives `404`.
- `streak` is your own, or someone else's only if you both share; otherwise `null`.
- Sorted: you, then people sharing, then the rest, each by name.
- `sharingActivities` (top level): you share your activities. `sharesActivities` (each member): they share theirs. Only sent as `true` to a viewer who shares totals, so people who don't share can't see who does.

### `GET /api/members/:key/activities`

One person's runs and walks this week, newest first: `{ key, nickname, isYou, week, totals: { distance, movingTime, sweat, activities }, activities: [{ id, sportType, startDate, distance, movingTime, elevation, sweat, tooFast, url }] }`. Activity titles are never included.

Sharing activities takes both opt-ins: `share_opt_in` (weekly totals) and `share_activities`. `POST /api/me` accepts `shareActivities` (boolean); when it's left out, the setting stays as it is.

| Status | When |
|--------|------|
| 403 | You don't share your activities (except for your own key), or they don't share theirs |
| 404 | No one in the group has that key |

### Awards

`GET /api/awards` → `{ "awards": [{ "id": "mvp", "earnedAt": "2026-12-20T14:05:00.000Z", "isNew": true, "friends": ["Sam"] }] }`, one entry for every award in `public/award-list.js`. `earnedAt` is `null` if you don't have it.

`friends` are people in the current room who have it, following the sharing switches: awards from weekly totals and wins when you both share totals, and awards from single activities only when you both share activities too.

`POST /api/awards/seen` `{ "ids": ["mvp"] }` → `{ "newAwards": 0 }`. `GET /api/leaderboard` also returns `newAwards`, the red number on the trophy.

Awards are worked out in `src/awards.js`: after every sync for the ones a week's activities can earn, and when the week closes for wins, Bare Minimum and By a Whisker (its weekend starts on Saturday 00:00). Up Before the Rooster and By a Whisker use the clock where each activity started, like the week itself. Winning counts only in a room with 5 or more people sharing that week (`MIN_TEAM`). Good weeks are 20 Sweat or more, whatever the room's target (`AWARD_SWEAT`). Only Well Done depends on the target: 150% of it, counting targets of 20 or more. In several rooms, the lowest of those counts.

**Twins** goes to both people when two runs or walks in the same room match: Strava lists at least one as a group activity (the first one uploaded can still say it was alone), they started within 15 minutes of each other, both are 500 m or more, and the shorter is at least 80% of the longer. Both people must share in that room. Strava can take a while to link two uploads, so it may come with a later sync; if that only happens after the week ends, it's missed.

**The Traveller** needs 20 Sweat in one week inside each of 3 countries. Two countries in one week each need 20 of their own. The country comes from the activity's time zone, so territories with their own ISO code (Hong Kong, Guam) count separately.

### Push notifications

`GET /api/push` → `{ "enabled": true, "publicKey": "BDNt…", "devices": 1 }`. `enabled` is false when `VAPID_PUBLIC_KEY` or `VAPID_PRIVATE_KEY` is missing; everything else in the app still works.

`POST /api/push/subscribe` takes the browser's `PushSubscription` JSON (`{ endpoint, keys: { p256dh, auth } }`):
- 503 if push isn't set up, 400 if the subscription is invalid.
- `endpoint` must be `https` on a known push service (`*.push.apple.com`, `fcm.googleapis.com`, `updates.push.services.mozilla.com`, `*.notify.windows.com`). This stops a subscription from turning the Worker into a request proxy.
- `p256dh` must be a 65-byte uncompressed P-256 key and `auth` 16 bytes.
- Up to 5 devices per person; the oldest is dropped.

`POST /api/push/unsubscribe` `{ endpoint }` removes it. `POST /api/push/test` → `{ ok, delivered }`.

Sending (`src/push.js`): payloads are encrypted with `aes128gcm` (RFC 8291) and signed with a VAPID ES256 JWT (RFC 8292) whose subject is `BASE_URL`. Each send counts against the subrequest budget, and one invocation sends at most 20. A 404 or 410 from the push service deletes the subscription.

When they're sent:
- **Overtakes** (`src/overtake.js`): after a webhook or manual sync adds Sweat, anyone sharing whose Sweat you just passed this week gets "Kha passed you", unless you already told them in the last 3 hours.
- **Monday recap** (`src/weekly.js`): see Background jobs.

### `POST /api/logout`

Body `{}`. Deletes this session and clears `sid`. Returns `{ "ok": true }`.

### `POST /api/disconnect`

Body `{}`. Revokes the token at Strava (`POST /oauth/revoke`). A failed revoke is logged, and the request carries on. Then it deletes the athlete row, which cascades to activities and sessions, and clears `sid`. Returns `{ "ok": true }`.

---

## Webhook routes

### `GET /webhook` (subscription check)

Strava calls this once when you create the subscription.

Query: `hub.mode=subscribe`, `hub.challenge=<random>`, `hub.verify_token=<yours>`.

- If the mode is `subscribe` and the token matches `STRAVA_WEBHOOK_VERIFY_TOKEN` (constant-time compare): `200` with `Content-Type: application/json` and the body `{ "hub.challenge": "<random>" }`, **within 2 seconds**.
- Otherwise `403`.

### `POST /webhook` (events)

```json
{
  "aspect_type": "create",
  "event_time": 1765876200,
  "object_id": 16290543210,
  "object_type": "activity",
  "owner_id": 134815,
  "subscription_id": 120475,
  "updates": {}
}
```

1. **Reply `200` first**, then process in `ctx.waitUntil()`, which gives up to 30 s more after the response. Strava needs the 200 within 2 seconds.
2. If `STRAVA_SUBSCRIPTION_ID` is set and doesn't match, log and drop the event.
3. Run `handleEvent(event)`. Events can be processed at the same time and out of order; each one fetches the current state from Strava, so that's safe (see [Cloudflare Workers + D1, section 6a](11-cloudflare-workers.md#6a-webhooks-on-workers)).
4. Errors are logged; the catch-up fixes anything an error left behind.

Rules are in [Flows: event handling](02-flows.md#event-handling-rules).

---

## Security headers (every response)

```http
Content-Security-Policy: default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'
X-Content-Type-Options: nosniff
Referrer-Policy: same-origin
```

The Worker sets these on its own responses. Static files get the same three from `public/_headers`.

## Static file caching

| Files | `Cache-Control` |
|-------|-----------------|
| Every static file (`public/_headers`, rule `/*`) | `no-cache` (revalidate every time, cheap with ETags) |
| All `/api/*` and `/auth/status` | `no-store` |

## Background jobs (Cron Triggers)

There's no long-running server. `src/index.js` exports `fetch` and `scheduled`, and one cron in `wrangler.jsonc` drives the jobs:

- `*/15 * * * *`: `closeWeekIfNeeded()`, `purge()`, then `reconcileSome({ budget: 35 })`, which re-syncs athletes not synced for `RECONCILE_HOURS` (6), oldest first, within the subrequest budget.

`closeWeekIfNeeded()` runs once per week, on the first cron after Sunday is over for the person furthest behind (`src/week.js`). It claims the week in `app_state` (`recap_week`), so two runs that overlap can't both close it. The most Sweat wins the week (ties all win). It writes each member's totals to `weekly_results`, records who won and who hit the target in `season_weeks`, updates streaks, and sends the recap push ("Ann won with 28.8 Sweat. You: 2nd, 7.2 Sweat. 1 of 2 hit 30 Sweat."). The first cron after deploying only records the current week and sends nothing.

`loadConfig(env)` runs on the first request or cron. If settings are missing, every request returns 500 and the log names the missing settings.
