# 9. Testing

You can't point automated tests at the real Strava, because a real sign-in needs a person to approve it. Instead, run the backend against a **mock Strava server** on localhost. The backend reads two optional settings that only the tests change:

```bash
STRAVA_OAUTH_BASE=http://127.0.0.1:<mockPort>/oauth
STRAVA_API_BASE=http://127.0.0.1:<mockPort>/api/v3
```

## Test setup

```mermaid
flowchart LR
    RUNNER["node --test"] --> E2E["e2e.test.js"]
    E2E -- "start on random port" --> MOCK["mock-strava.js<br/>/oauth/token, /oauth/revoke,<br/>/api/v3/athlete/activities,<br/>/api/v3/activities/:id"]
    E2E -- "test/harness.js: the Worker on dev/node-host.js,<br/>in-memory D1 shim" --> APP["Backend under test"]
    E2E -- "HTTP with a cookie jar" --> APP
    APP -- "Strava calls" --> MOCK
    E2E -- "seed athletes and activities,<br/>inspect revoke and refresh calls" --> MOCK
```

- Use Node's built-in runner: `npm test` (`node --test "test/*.test.js"`). No Jest needed.
- `test/harness.js` starts the Worker (`src/index.js`) behind `dev/node-host.js`, which routes like Cloudflare (`run_worker_first`, `public/`, `_headers`), with an in-memory D1 shim (`dev/d1-shim.js`) that applies `migrations/`.
- `npm run smoke` runs the main flows on the real Workers runtime (`wrangler dev`). See [Cloudflare Workers + D1, section 8](11-cloudflare-workers.md#8-testing).
- The mock issues `at-<athleteId>-<random>` access tokens and accepts codes like `code-101` (which means athlete 101).
- Use `fetch(..., { redirect: 'manual' })` and keep a small cookie jar from `res.headers.getSetCookie()`.
- Webhook processing runs in `ctx.waitUntil()`. The host tracks those promises, and `host.idle()` waits for them. `host.scheduled(cron)` runs a cron.

## Unit tests

| Area | Cases |
|------|-------|
| Weeks in several time zones (`test/week.test.js`) | Runs count on their own clock, the close waits for the last Sunday, a closed week never reopens |
| `currentWeek` | Brisbane on Wed 16 Dec 2026 17:00 → `2026-12-13T14:00Z` to `2026-12-20T14:00Z` |
| | Exactly Monday 00:00 local belongs to the new week, and 23:59:59 Sunday to the old one |
| | Sydney week across the DST start (Sun 4 Oct 2026): starts `2026-09-27T14:00Z`, ends `2026-10-04T13:00Z` |
| `sportFilter` | `run` and `walk` include lists. `all` and unknown values mean both lists. |
| Formatting (frontend) | `5h 07m` from 18,420 s. `59m 59s` rounds to `1h 00m`, not `60m`. `42.3 km`. |
| `defaultNickname` | "Sam" + "Kim" → "Sam K.". Missing last name → "Sam". Nothing → "Athlete". Cut to 24 characters. |

## End-to-end tests (against the mock)

| # | Scenario | Expect |
|---|----------|--------|
| 1 | `GET /webhook` with the correct verify token | `200 {"hub.challenge": "<value>"}` |
| 2 | `GET /webhook` with a wrong token | `403` |
| 3 | `/auth/start` with a wrong room code | `403`, no `pl` cookie |
| 4 | New athlete signs in **without** a room code | Callback page "Room code needed". Mock recorded a revoke. No athlete row. |
| 5 | Sign-in, **same** cookie jar | Callback `303 /` with `sid`. `/api/me` works. |
| 6 | Sign-in, callback from a **different** cookie jar | Callback page "You're connected". `/auth/status` with the original jar returns `done` and sets `sid`. |
| 7 | `/auth/status` called again after `done` | `none` (claim already used) |
| 8 | Returning athlete signs in without a code | Allowed. Nickname and opt-in kept. |
| 9 | Callback `scope=read` only | "Activity access needed" |
| 10 | Onboard two athletes, only one opts in | The opted-in viewer sees 1 entry. The non-sharing viewer sees `entries: []` and their own `me` totals. |
| 11 | Activities: 2 runs, 1 walk and 1 ride this week, 1 run last week | `sport=run` sums 2 runs. `sport=walk` sums 1. The ride isn't stored. Last week's run isn't counted. |
| 12 | Webhook `create` for a new activity this week | Appears after `host.idle()` |
| 13 | Webhook `update` where the mock now returns `private: true` | Row removed |
| 14 | Webhook `delete` | Row removed |
| 15 | Webhook athlete `authorized: "false"` | While Strava still accepts their tokens (a forged event): nothing deleted. After they really revoke: athlete, activities and sessions gone, `/api/me` returns 401. |
| 16 | Webhook with a wrong `subscription_id` (when set) | Ignored |
| 17 | Expired token in DB, then `/api/sync` | Mock saw a refresh. New tokens stored. Sync OK. |
| 18 | `/api/sync` twice within 60 s | Second returns `429` with `retryAfter` |
| 19 | `POST /api/me` with `text/plain` | `415` |
| 20 | `POST /api/me` with a nickname longer than 24 characters, or empty | `400` |
| 21 | `/api/disconnect` | Mock saw a revoke. Athlete row gone. `sid` cleared. |
| 22 | `purge()` with an activity whose `fetched_at` is 8 days old | Deleted |

`test/rooms.test.js` covers several rooms in one app:

| Scenario | Expect |
|----------|--------|
| `INVITE_CODE` set, first sign-in | Room 1 takes the code; a room made with `createRoom()` starts at 20 Sweat |
| Boards, People and room codes | Each room sees only its own members and code |
| Join a second room | Not onboarded there; own name and sharing per room; the board follows the open room |
| Sign in on another device with another room's code | Joins it there; each device keeps its own open room; without a code, the room joined last |
| Targets | Proposals, votes and majorities count per room; a vote on another room's proposal is refused |
| Activities of someone in another room | `404` |
| Week close | Winners, results, streaks, recap and Winners history per room, each with its room's target |
| Leave | Gone from that room's board and history; leaving your last room is refused (`409`) |
| Overtakes | Only people sharing in a room you share in hear about it, with your name and the room's name there |

## Trying webhooks by hand

With the server running locally:

```bash
# Subscription check
curl "http://localhost:3000/webhook?hub.mode=subscribe&hub.challenge=abc&hub.verify_token=$STRAVA_WEBHOOK_VERIFY_TOKEN"

# A fake activity event (the backend will try to fetch it from Strava)
curl -X POST http://localhost:3000/webhook \
  -H 'Content-Type: application/json' \
  -d '{"object_type":"activity","object_id":1,"aspect_type":"create","owner_id":134815,"subscription_id":120475,"event_time":1765876200,"updates":{}}'
```

## Manual checklist on real iPhones

Do this on both an iPhone 13 and an iPhone 17.

- [ ] Open the URL in Safari. The install hint shows.
- [ ] Add to Home Screen. The icon and name look right, and it opens full screen with no Safari bars.
- [ ] Content isn't hidden under the notch, Dynamic Island or home indicator.
- [ ] Enter the room code, then Connect with Strava. Strava's approval page appears.
- [ ] After approving, you end up signed in, whether Strava finished in the app, in Safari or in the Strava app.
- [ ] Choose a name and opt in. The board shows you.
- [ ] Record a short walk on Strava. It appears on the board within about a minute.
- [ ] Set that walk to "Only You" on Strava. It disappears.
- [ ] Switch metric and sport chips. Sorting and totals look right.
- [ ] Turn on Airplane Mode and reopen. The app shell loads with an offline message, not a blank screen.
- [ ] Turn sharing off. Friends no longer see you, and you no longer see them.
- [ ] Disconnect. You're back at Join, and the app is gone from Strava → Settings → My Apps.
- [ ] Check the "Powered by Strava" logo, the official Connect button and the "View on Strava" links are in place.
