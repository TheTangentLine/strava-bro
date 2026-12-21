# 5. Data model

One Cloudflare D1 database (SQLite), bound to the Worker as `DB`. The schema is in `migrations/` (`0001_init.sql`, `0002_worker_state.sql`), applied with `npm run db:migrate:local` or `npm run db:migrate:remote`. D1 runs in WAL mode and enforces foreign keys. The tests and the demo use the same migrations on a local SQLite file through `dev/d1-shim.js`.

## Entity relationships

```mermaid
erDiagram
    ATHLETES ||--o{ ACTIVITIES : "records"
    ATHLETES ||--o{ SESSIONS : "signs in with"
    ATHLETES |o--o{ PENDING_LOGINS : "completes"

    ATHLETES {
        INTEGER id PK "Strava athlete id"
        TEXT nickname "shown on the board, 1 to 24 chars"
        INTEGER share_opt_in "0 or 1, default 0"
        INTEGER onboarded "0 or 1"
        TEXT access_token "about 6 h"
        TEXT refresh_token "replace whenever Strava sends a new one"
        INTEGER expires_at "epoch seconds"
        INTEGER last_sync_at "epoch ms"
        INTEGER created_at "epoch ms"
    }

    ACTIVITIES {
        INTEGER id PK "Strava activity id"
        INTEGER athlete_id FK "ON DELETE CASCADE"
        TEXT name "only shown to the owner"
        TEXT sport_type "Run, TrailRun, VirtualRun, Walk or Hike"
        INTEGER start_date "epoch ms UTC"
        REAL distance "metres"
        INTEGER moving_time "seconds"
        REAL elevation "total elevation gain, metres (0006)"
        TEXT country "ISO code, from the time zone (0013)"
        INTEGER together "1 if a group activity (0013)"
        INTEGER utc_offset "seconds from UTC where it started (0014)"
        INTEGER fetched_at "epoch ms, for the 7-day cap"
    }

    SESSIONS {
        TEXT token_hash PK "sha256 of the sid cookie"
        INTEGER athlete_id FK "ON DELETE CASCADE"
        INTEGER created_at "epoch ms"
        INTEGER last_seen_at "epoch ms"
    }

    PENDING_LOGINS {
        TEXT state_hash PK "sha256 of OAuth state"
        TEXT claim_hash UK "sha256 of the pl cookie"
        INTEGER invited "1 if a valid room code was given"
        INTEGER athlete_id "set when the callback completes"
        INTEGER created_at "epoch ms, expires after 15 min"
    }
```

## Schema

```sql
-- migrations/0001_init.sql (D1 runs in WAL mode with foreign keys on; no PRAGMAs needed)

CREATE TABLE IF NOT EXISTS athletes (
  id             INTEGER PRIMARY KEY,          -- Strava athlete id
  nickname       TEXT    NOT NULL,
  share_opt_in   INTEGER NOT NULL DEFAULT 0,
  onboarded      INTEGER NOT NULL DEFAULT 0,
  access_token   TEXT    NOT NULL,
  refresh_token  TEXT    NOT NULL,
  expires_at     INTEGER NOT NULL,             -- epoch seconds
  last_sync_at   INTEGER,                      -- epoch ms
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activities (
  id              INTEGER PRIMARY KEY,         -- Strava activity id
  athlete_id      INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL DEFAULT '',
  sport_type      TEXT    NOT NULL,
  start_date      INTEGER NOT NULL,            -- epoch ms, UTC
  distance        REAL    NOT NULL DEFAULT 0,  -- metres
  moving_time     INTEGER NOT NULL DEFAULT 0,  -- seconds
  fetched_at      INTEGER NOT NULL             -- epoch ms
);
CREATE INDEX IF NOT EXISTS activities_by_athlete ON activities(athlete_id, start_date);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash    TEXT    PRIMARY KEY,
  athlete_id    INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_logins (
  state_hash  TEXT    PRIMARY KEY,
  claim_hash  TEXT    NOT NULL UNIQUE,
  invited     INTEGER NOT NULL DEFAULT 0,
  athlete_id  INTEGER,
  created_at  INTEGER NOT NULL
);
```

```sql
-- The group's weekly target. At most one 'active' and one 'pending' row.
CREATE TABLE IF NOT EXISTS targets (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  metric       TEXT    NOT NULL CHECK (metric IN ('distance', 'movingTime')),
  value        REAL    NOT NULL,             -- metres or seconds, per person per week
  proposed_by  INTEGER REFERENCES athletes(id) ON DELETE SET NULL,
  status       TEXT    NOT NULL CHECK (status IN ('pending', 'active')),
  created_at   INTEGER NOT NULL,
  decided_at   INTEGER
);

CREATE TABLE IF NOT EXISTS target_votes (
  target_id   INTEGER NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  vote        TEXT    NOT NULL CHECK (vote IN ('agree', 'decline')),
  voted_at    INTEGER NOT NULL,
  PRIMARY KEY (target_id, athlete_id)
);
```

Targets aren't Strava data, so the 7-day rule doesn't apply and they carry over between weeks. A declined or withdrawn proposal is deleted, along with its votes.

`0001_init.sql` also adds two partial unique indexes, so there can never be two pending or two active targets, even if two Worker invocations race:

```sql
CREATE UNIQUE INDEX targets_one_pending ON targets(status) WHERE status = 'pending';
CREATE UNIQUE INDEX targets_one_active  ON targets(status) WHERE status = 'active';
```

`migrations/0002_worker_state.sql` holds what the Node version kept in memory:

| Table or column | Purpose |
|---|---|
| `athletes.refresh_lock_until` | Lease (epoch ms) so only one invocation refreshes an athlete's Strava token at a time |
| `invite_failures(at)` | Wrong room codes, for the 20-per-hour lockout. Purged after an hour. |
| `app_state(key, value)` | Shared settings such as `strava_blocked_until` after a Strava 429 |

`migrations/0003_recap_streaks_push.sql` adds the weekly recap, streaks and push:

```sql
ALTER TABLE athletes ADD COLUMN target_streak INTEGER NOT NULL DEFAULT 0;  -- weeks in a row on target

CREATE TABLE weekly_results (             -- last week only, for the Monday recap
  week_start   INTEGER NOT NULL,          -- epoch ms
  athlete_id   INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  shared       INTEGER NOT NULL,          -- were they sharing when the week closed?
  distance     REAL    NOT NULL,
  moving_time  INTEGER NOT NULL,
  activities   INTEGER NOT NULL,
  target_metric TEXT, target_value REAL,  -- the active target, if any
  hit          INTEGER,                   -- 1, 0, or NULL with no target
  PRIMARY KEY (week_start, athlete_id)
);

CREATE TABLE push_subscriptions (         -- one row per device with notifications on
  endpoint   TEXT PRIMARY KEY,
  athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL, auth TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE overtake_notices (           -- throttle: when athlete_id was last told by_id passed them
  athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  by_id      INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  at         INTEGER NOT NULL,
  PRIMARY KEY (athlete_id, by_id)
);
```

`app_state` also holds `recap_week`: the start of the last week that was closed.

`migrations/0004_season.sql` adds the weekly winners history (the Winners screen):

```sql
CREATE TABLE season_weeks (               -- one row per person who shared, per closed week
  week_start  INTEGER NOT NULL,
  season      INTEGER NOT NULL,           -- calendar year the week starts in, for grouping
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  won         INTEGER NOT NULL,           -- most Sweat that week (ties all win)
  hit         INTEGER,                    -- hit the target: 1, 0, or NULL with no target
  PRIMARY KEY (week_start, athlete_id)
);
```

`migrations/0005_run_walk_targets.sql` splits the target into a run part and a walk part:

```sql
ALTER TABLE targets ADD COLUMN run_value   REAL NOT NULL DEFAULT 0;  -- metres of running per person per week
ALTER TABLE targets ADD COLUMN walk_value  REAL NOT NULL DEFAULT 0;  -- metres of walking (walks and hikes)
ALTER TABLE targets ADD COLUMN total_value REAL NOT NULL DEFAULT 0;  -- older targets only: runs and walks together
ALTER TABLE weekly_results ADD COLUMN target_run REAL;               -- and target_walk, target_total: the week's target
```

A distance target from before becomes `total_value`; time targets are dropped. `target_votes.vote` now keeps 'decline' votes too: a decline no longer deletes the proposal.

`migrations/0006_sweat.sql` adds Sweat scoring ([SWEAT.md](../SWEAT.md)) and makes the target a number of Sweat:

```sql
ALTER TABLE activities ADD COLUMN elevation REAL NOT NULL DEFAULT 0;   -- total elevation gain, metres
ALTER TABLE targets ADD COLUMN sweat_value REAL NOT NULL DEFAULT 0;    -- Sweat per person per week
ALTER TABLE weekly_results ADD COLUMN sweat REAL NOT NULL DEFAULT 0;   -- the week's Sweat
ALTER TABLE weekly_results ADD COLUMN target_sweat REAL;               -- the week's target
```

Sweat isn't stored per activity: it's computed in SQL from distance, moving time and elevation (`sweatSql()` in `src/goal.js`, with λ = 5 and a 25 km/h cap), so a change to the formula applies at once. A pending km proposal is dropped, and an active km target becomes 30 Sweat. The run, walk and total columns are no longer read. New rows still fill `metric` ('distance') and `value` (the Sweat) so the old columns' constraints hold. Rows saved before 0006 have elevation 0 until the next sync fills it in.

`migrations/0007_share_activities.sql` adds a second, separate opt-in:

```sql
ALTER TABLE athletes ADD COLUMN share_activities INTEGER NOT NULL DEFAULT 0;  -- show my activity list to the group
```

It only counts while `share_opt_in` is on too, and only between two people who both have it on. Off for everyone to start.

`migrations/0008_default_target.sql` gives a new room a starting target of 20 Sweat (`DEFAULT_SWEAT_TARGET`), only if it has no active target yet.

`migrations/0009_rooms.sql` lets one app hold several rooms, each with its own code, board, target, votes and winners. One Strava account can be in several rooms:

```sql
CREATE TABLE rooms (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  invite_code TEXT UNIQUE COLLATE NOCASE,  -- the room code; NULL until set
  created_at  INTEGER NOT NULL
);

CREATE TABLE room_members (                -- what used to be per athlete is now per room
  room_id          INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  athlete_id       INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  nickname         TEXT NOT NULL,          -- your name in this room
  share_opt_in     INTEGER NOT NULL DEFAULT 0,
  share_activities INTEGER NOT NULL DEFAULT 0,
  onboarded        INTEGER NOT NULL DEFAULT 0,
  target_streak    INTEGER NOT NULL DEFAULT 0,
  joined_at        INTEGER NOT NULL,
  PRIMARY KEY (room_id, athlete_id)
);

ALTER TABLE targets        ADD COLUMN room_id INTEGER NOT NULL DEFAULT 1;  -- one active and one pending per room
ALTER TABLE sessions       ADD COLUMN room_id INTEGER;  -- the room this device has open
ALTER TABLE pending_logins ADD COLUMN room_id INTEGER;  -- the room whose code was typed
-- weekly_results and season_weeks are rebuilt with room_id in their primary key.
```

Everything that existed goes into room 1 ("Our room", code NULL), and everyone becomes a member of it with their current name, sharing choices and streak. The `targets_one_pending` and `targets_one_active` indexes are now on `(room_id)`. The old `athletes.nickname`, `share_opt_in`, `share_activities`, `onboarded` and `target_streak` columns stay but are no longer read (`athletes.nickname` is the default name in a room you join). Activities, Strava tokens and push devices stay per athlete: your runs count in every room you're in.

The room code of room 1 is filled in the first time someone signs in or joins, from the optional `INVITE_CODE` secret (`ensureBootstrapRoom` in `src/rooms.js`), or with `npm run room -- code 1 <code>`. New rooms are made with `npm run room -- create "Name"`, which also gives them a 20 Sweat target.

`migrations/0010_room_rename.sql` adds `rooms.renamed_by` (athlete id) and `rooms.renamed_at`: anyone in a room can rename it from the People screen, and People says who did last. The name is looked up in `room_members`, so it disappears if that person leaves.

`migrations/0011_awards.sql` adds awards. They belong to the Strava account, not to a room:

```sql
CREATE TABLE awards (
  athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  award_id   TEXT    NOT NULL,   -- see public/award-list.js
  earned_at  INTEGER NOT NULL,
  seen_at    INTEGER,            -- NULL until they open Awards: the red number on the icon
  PRIMARY KEY (athlete_id, award_id)
);
ALTER TABLE athletes ADD COLUMN sweat_streak INTEGER NOT NULL DEFAULT 0;  -- closed weeks in a row with 20+ Sweat
ALTER TABLE athletes ADD COLUMN sweat_misses INTEGER NOT NULL DEFAULT 0;  -- closed weeks in a row without
```

Only the award's id and dates are kept, never the activity that earned it. An award stays even if that activity is later deleted.

`migrations/0012_bare_minimum.sql` adds `athletes.bare_streak`: closed weeks in a row between 20.0 and 20.9 Sweat, for Bare Minimum.

`migrations/0013_twins_traveller.sql` adds what Twins and The Traveller need: `activities.country`, `activities.together`, and a table of the countries where someone had 20 Sweat in a week. Its rows are deleted when they earn The Traveller, so there are never more than two per person.

```sql
ALTER TABLE activities ADD COLUMN country  TEXT;                        -- from the activity's time zone
ALTER TABLE activities ADD COLUMN together INTEGER NOT NULL DEFAULT 0;  -- Strava lists it as a group activity
CREATE TABLE award_countries (
  athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  country    TEXT    NOT NULL,
  PRIMARY KEY (athlete_id, country)
);
```

`migrations/0014_local_time.sql` adds `activities.utc_offset`, so awards about the time of day follow the runner's own clock.

`migrations/0015_everyones_week.sql` adds `athletes.utc_offset`, the offset of each person's latest run or walk, which decides when the week closes. It also changes what `week_start` (and `recap_week` in `app_state`) means: Monday 00:00 as a wall-clock time written as if it were UTC, so it's the same number in every time zone.

## Mapping Strava fields to columns

| Column | Strava field (`SummaryActivity` / `DetailedActivity`) | Notes |
|--------|------------------------------------------------------|-------|
| `id` | `id` | 64-bit. Send it to the browser as a string. |
| `name` | `name` | Cut to 200 characters |
| `sport_type` | `sport_type`, falling back to `type` | `type` is the older field |
| `start_date` | `start_date` (ISO, UTC) | `Date.parse()` → ms |
| `distance` | `distance` | metres |
| `moving_time` | `moving_time` | seconds |
| `elevation` | `total_elevation_gain` | metres, negative or missing counts as 0. Used for Sweat. |
| `country` | `timezone`, like `(GMT+07:00) Asia/Ho_Chi_Minh` | ISO 3166 code, from the list in `src/countries.js`. `start_latlng` is never read. |
| `utc_offset` | `start_date_local` minus `start_date` | seconds from UTC where it started (0014): decides which week it counts in, and Up Before the Rooster and By a Whisker. NULL falls back to `LEADERBOARD_TZ`. |
| `together` | `athlete_count` | 1 if it's over 1: Strava lists it as a group activity |

Skip any activity where `private === true` or `visibility === 'only_me'`, and any that isn't a run or walk (`Run`, `TrailRun`, `VirtualRun`, `Walk`, `Hike`).

## Retention rules

| Data | Kept until | Enforced by |
|------|-----------|-------------|
| Activities | The end of their week, and never more than 7 days after being fetched | `purge()` every 15 min: `DELETE FROM activities WHERE start_date < :weekStart OR fetched_at < :now - 7 days` |
| Athlete row and tokens | The person disconnects, or revokes in Strava | `/api/disconnect`, deauth webhook |
| Countries for The Traveller (`award_countries`) | They earn it, or disconnect | `awards.check()`, cascade |
| Sessions | 180 days without use, sign out, or disconnect | `purge()`, `/api/logout`, cascade |
| Pending logins | 15 minutes, or collected | `purge()`, `/auth/status`, callback |
| Weekly results | 2 days after their week ends | `purge()`, disconnect cascade |
| Streak counter | The person disconnects | Disconnect deletes the athlete row |
| Weekly winners (`season_weeks`: won / hit flags) | The person disconnects | Disconnect cascade |
| Push subscriptions | Turned off, sign out, disconnect, or the push service returns 404/410 | `/api/push/unsubscribe`, cascade, `push.notify()` |
| Overtake notices | The person disconnects (one row per pair, overwritten) | Cascade |

## Key queries

**Weekly totals for the leaderboard.** A `LEFT JOIN` keeps people with zero activities on the board. The sport filter goes in the `ON` clause for the same reason.

```sql
SELECT a.id            AS athleteId,
       a.nickname      AS nickname,
       a.share_opt_in  AS shareOptIn,
       COALESCE(SUM(act.distance), 0)        AS distance,
       COALESCE(SUM(act.moving_time), 0)     AS movingTime,
       COUNT(act.id)                         AS activities
  FROM athletes a
  LEFT JOIN activities act
    ON act.athlete_id = a.id
   AND act.start_date >= :weekStart
   AND act.start_date <  :weekEnd
   AND act.sport_type IN ('Run', 'TrailRun', 'VirtualRun')   -- or the walk types, or both for all
 GROUP BY a.id;
```


**Full sync for one athlete** (one transaction):

```sql
DELETE FROM activities
 WHERE athlete_id = :id AND start_date >= :weekStart AND start_date < :weekEnd;
-- then, for each activity from Strava:
INSERT INTO activities (…) VALUES (…)
ON CONFLICT(id) DO UPDATE SET name = excluded.name, sport_type = excluded.sport_type, …;
```

**Saving tokens on sign-in** (keeps the nickname and opt-in for returning users):

```sql
INSERT INTO athletes (id, nickname, access_token, refresh_token, expires_at, created_at)
VALUES (:id, :defaultNickname, :access, :refresh, :expiresAt, :now)
ON CONFLICT(id) DO UPDATE SET
  access_token  = excluded.access_token,
  refresh_token = excluded.refresh_token,
  expires_at    = excluded.expires_at;
```

## Week boundaries

A week is stored as Monday 00:00 on a wall clock, written as if it were UTC (`2026-12-14T00:00:00Z`), so it's the same number in every time zone (`localWeek()` in `src/time.js`).

- **Which week an activity counts in:** `start_date + utc_offset * 1000`, its start on the clock where it started (`inWeekSql()` in `src/week.js`).
- **Which week is open:** the week it is for the person furthest behind, the smallest `athletes.utc_offset` (`weeks.current()`). It never goes back to a week that was already closed (`recap_week` in `app_state`).

| Example: Brisbane (GMT+10) and Vietnam (GMT+7) | Value |
|---|---|
| Week | `2026-12-14T00:00:00Z` to `2026-12-21T00:00:00Z`, on your own clock |
| Closes | `2026-12-20T17:00:00Z`: midnight in Vietnam, 3:00 AM in Brisbane |
| A run at 1:00 AM on Monday 21 Dec in Brisbane | Counts in the next week, and shows up when it opens |

## Backups

D1 Time Travel keeps a point-in-time history of the database for 7 days on the free plan, which matches Strava's 7-day rule. To restore:

```bash
npx wrangler d1 time-travel info leaderboard                       # current bookmark
npx wrangler d1 time-travel restore leaderboard --timestamp=<unix or RFC3339 time>
```

If you want a file, `npx wrangler d1 export leaderboard --remote --output=leaderboard.sql`. The export contains Strava tokens: keep it private and delete it within 7 days.
