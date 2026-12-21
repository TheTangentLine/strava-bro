# 2. Flows

Five flows cover everything the app does:

1. [A friend joins](#1-a-friend-joins) (once per person)
2. [Someone uploads an activity](#2-someone-uploads-an-activity)
3. [Someone opens the app](#3-someone-opens-the-app)
4. [Background jobs](#4-background-jobs)
5. [Someone leaves](#5-someone-leaves)

---

## 1. A friend joins

### Step by step

1. You send the friend the URL and the room code (each room has its own; see the People screen).
2. They open the URL in **Safari**, tap **Share → Add to Home Screen**, and open the app **from the Home Screen**.
3. They enter the room code and tap **Connect with Strava**.
4. The backend creates a *pending login* and sends the app to Strava's approval page.
5. They approve. Strava redirects to `/auth/callback` with a one-time `code`.
6. The backend exchanges the code for tokens, saves the athlete and pulls this week's activities.
7. The app ends up with a session cookie (see the two cases below), and the friend picks a nickname and opts in.

### Why there's a "pending login"

On iPhone, **a Home Screen web app has its own cookie store, separate from Safari's**. Strava's approval page might finish inside the Home Screen app, or it might open in Safari or the Strava app. If the callback lands somewhere else, it arrives without the app's cookies, so the backend can't just set a session there.

The fix uses two random values created at `/auth/start`:

| Value | Where it lives | Purpose |
|-------|----------------|---------|
| `state` | Sent to Strava, comes back in the callback URL | Finds the pending login and protects against CSRF |
| `claim` | An HttpOnly cookie (`pl`) in the app only | Proves "I'm the app that started this sign-in" |

Only their SHA-256 hashes are stored. Keeping them separate means someone who sees the callback URL (in browser history, say) can't take over the session.

### Sequence

```mermaid
sequenceDiagram
    autonumber
    actor F as Friend
    participant A as Home Screen app
    participant B as Backend
    participant S as Strava
    participant X as Safari or Strava app

    F->>A: Enter room code, tap Connect with Strava
    A->>B: POST /auth/start with inviteCode (the room code)
    B->>B: Check code, create pending login (hash of state, hash of claim, invited, room)
    B-->>A: 200 with Strava authorize URL, Set-Cookie pl=claim (15 min)
    A->>A: Remember "connecting" in localStorage
    A->>S: Open authorize URL (scope activity:read, state)
    F->>S: Approve access

    alt Callback lands in the Home Screen app (same cookie store)
        S->>A: Redirect to /auth/callback?code&state&scope
        A->>B: GET /auth/callback with cookie pl
        B->>S: POST /oauth/token (code, client secret)
        S-->>B: access_token, refresh_token, expires_at, athlete
        B->>B: Save athlete and tokens
        B->>S: GET /athlete/activities?after=Monday
        S-->>B: This week's activities
        B->>B: Store this week's rows
        B-->>A: 303 to / with Set-Cookie sid (session), clear pl
    else Callback lands in Safari or the Strava app (different cookie store)
        S->>X: Redirect to /auth/callback?code&state&scope
        X->>B: GET /auth/callback (no pl cookie)
        B->>S: POST /oauth/token
        S-->>B: Tokens and athlete
        B->>B: Save athlete, sync week, mark pending login as done
        B-->>X: Page "You're connected, switch back to the app"
        F->>A: Switch back to the Home Screen app
        loop Every 2 s while visible, and on returning to the app
            A->>B: GET /auth/status with cookie pl
            B-->>A: status pending, or done with Set-Cookie sid
        end
    end

    A->>B: GET /api/me
    B-->>A: nickname, onboarded false
    F->>A: Pick nickname, tick "Share my weekly totals"
    A->>B: POST /api/me with nickname and shareOptIn
    B-->>A: Saved
    A->>B: GET /api/leaderboard
    B-->>A: This week's board
```

### Sign-in edge cases

| Situation | What happens |
|-----------|--------------|
| Wrong room code | `403 "That room code isn't right."`. After 20 wrong codes in an hour, `/auth/start` and `/api/rooms/join` return 429 for that hour. |
| New athlete with no room code | The callback revokes the new Strava token and shows "Room code needed". |
| Returning athlete (already in DB), no code | Allowed, and opens the room they joined last. The room code is only needed the first time. |
| Returning athlete with another room's code | Joins that room too and opens it. Their other rooms stay. |
| User unticks the activities permission on Strava | `scope` lacks `activity:read`, so the callback shows "Activity access needed". |
| User taps Cancel on Strava | The callback gets `error=access_denied` and shows "Connection cancelled". |
| Pending login older than 15 minutes | "Link expired". The app's poll gets `expired` and returns to the join screen. |
| Callback opened twice | The second time shows "You're connected". The code is single-use anyway. |
| 11th person tries to join | Strava refuses, because athlete capacity is 10. |

---

## 2. Someone uploads an activity

```mermaid
sequenceDiagram
    autonumber
    actor F as Friend
    participant S as Strava
    participant B as Backend
    participant D as SQLite

    F->>S: Finish and upload a run
    S->>B: POST /webhook (object_type activity, aspect_type create, object_id, owner_id)
    B-->>S: 200 OK immediately (must be within 2 s)
    Note over B: Work continues in an in-process queue, one event at a time
    B->>B: Check subscription_id matches, check owner is a known athlete
    B->>D: Read owner's tokens
    opt Access token expires within 2 minutes
        B->>S: POST /oauth/token (grant_type refresh_token)
        S-->>B: New access_token and refresh_token
        B->>D: Save both (the old refresh token stops working)
    end
    B->>S: GET /api/v3/activities/{object_id}
    S-->>B: Activity
    alt Started this week and not private
        B->>D: Upsert activity row (only the needed fields)
    else Last week, or private
        B->>D: Delete row if present
    end
```

### Event handling rules

| Event | Action |
|-------|--------|
| `activity` + `create` | Fetch, then upsert if it's this week |
| `activity` + `update` (title, type or privacy) | Fetch again, then upsert or delete |
| `activity` + `delete` | Fetch it from Strava first, like an update: delete the row only if Strava no longer shows it (404 or 403). A forged delete for an activity that still exists changes nothing. |
| Activity made "Only You" | With `activity:read`, Strava sends a **delete** event; the fetch fails (or returns it as "Only You", which is skipped), so the row is deleted |
| Activity made visible again | Strava sends a **create** event, so it's fetched and upserted |
| Fetch returns 404 or 403 | Delete the row |
| `athlete` + `update` with `authorized: "false"` | Ask Strava first: list one activity with the athlete's tokens. If Strava refuses them (400 or 401), delete the athlete; their activities and sessions go with them (cascade). If Strava still accepts them, the event is forged: ignore and log. If Strava can't be reached, keep the data and log. |
| Unknown `owner_id` | Ignore |
| Wrong `subscription_id` | Ignore and log |

One save on Strava can produce several events, so every handler must be safe to run twice (idempotent). Upserts and deletes are.

---

## 3. Someone opens the app

```mermaid
sequenceDiagram
    autonumber
    actor F as Friend
    participant A as Home Screen app
    participant W as Service worker
    participant B as Backend
    participant D as SQLite

    F->>A: Tap the Home Screen icon
    A->>W: Load index.html, app.js, styles.css
    W->>B: Fetch from network first
    B-->>W: Files
    W-->>A: Files (falls back to cache when offline)
    A->>B: GET /api/me
    B-->>A: nickname, shareOptIn, onboarded
    A->>B: GET /api/leaderboard?sport=all
    B->>D: Sum this week per athlete (optionally filtered by sport)
    D-->>B: Totals
    B-->>A: week, sharing, me, entries, myActivities, lastSyncAt
    A->>A: Sort by the chosen metric, render ranks, bars and "x km behind Sam"
    Note over A,B: No Strava calls when viewing, so it's instant and uses no rate limit
    opt User taps Refresh (at most once a minute)
        A->>B: POST /api/sync
        B->>B: Full sync for this user only
        B-->>A: ok, then the app reloads the board
    end
```

The app also reloads the board when it comes back to the foreground, if the data is more than 60 seconds old.

---

## 4. Background jobs

```mermaid
flowchart TB
    START(["Backend starts"]) --> FIRST["After 5 s: purge, then catch-up"]
    FIRST --> TIMERS{{"Timers"}}
    TIMERS -- "every 15 min" --> PURGE["Purge"]
    TIMERS -- "every 6 h" --> CATCH["Catch-up"]

    PURGE --> P1["Delete activities that started before this Monday 00:00"]
    PURGE --> P2["Delete activities fetched more than 7 days ago"]
    PURGE --> P3["Delete pending logins older than 15 min"]
    PURGE --> P4["Delete sessions idle for more than 180 days"]

    CATCH --> C1["For each athlete: GET /athlete/activities?after=Monday"]
    C1 --> C2["Replace this week's rows for that athlete"]
    C2 --> C3["Errors are logged, the loop carries on"]
```

**Why catch-up exists:** if the backend is unreachable or an event fails, Strava's webhook gets no 200. Strava makes three attempts in total and then gives up on that event. The catch-up fills the gap: a cron every 15 minutes re-syncs anyone not synced in the last 6 hours, a few athletes per run (see [Cloudflare Workers + D1, section 6](11-cloudflare-workers.md#6-background-jobs-cron-triggers)).

**Rate-limit cost for 6 friends** is about 24 list calls a day for catch-up, plus one call per activity event, plus manual refreshes: roughly 100 requests a day against a read limit of 2,000.

**Week rollover:** everyone has their own Monday to Sunday: an activity counts in the week it was on the clock where it started. The week closes, for everyone at once, when Sunday is over for the person furthest behind, judged by each one's latest run or walk (`src/week.js`). With Brisbane (GMT+10) and Vietnam (GMT+7) that's 3:00 AM in Brisbane. A run someone already did on their Monday is kept, and shows up once the new week opens. The next cron (every 15 minutes) then saves the results and clears last week. A closed week never reopens, even if someone turns up further behind.

---

## 5. Someone leaves

```mermaid
sequenceDiagram
    autonumber
    actor F as Friend
    participant A as Home Screen app
    participant B as Backend
    participant S as Strava
    participant D as SQLite

    alt Disconnect from inside the app
        F->>A: Settings, then Disconnect Strava and delete my data
        A->>A: Ask to confirm
        A->>B: POST /api/disconnect
        B->>S: POST /oauth/revoke (Basic auth with client id and secret, token)
        S-->>B: 200
        B->>D: Delete athlete (cascades to activities and sessions)
        B-->>A: 200, clear sid cookie
        A->>A: Back to the join screen
    else Revoked from Strava's settings
        F->>S: Settings, then My Apps, then Revoke Access
        S->>B: POST /webhook (object_type athlete, updates authorized false)
        B-->>S: 200
        B->>D: Delete athlete (cascades)
        Note over A: The next API call returns 401, and the app shows the join screen
    end
```

Signing out (`POST /api/logout`) only deletes the session on that device. Strava access and data stay.
