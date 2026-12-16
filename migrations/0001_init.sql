-- Tables from docs/05-data-model.md. D1 runs in WAL mode and enforces foreign keys by
-- default, so the two PRAGMA lines from the Node version aren't needed.

CREATE TABLE IF NOT EXISTS athletes (
  id             INTEGER PRIMARY KEY,           -- Strava athlete id
  nickname       TEXT    NOT NULL,
  share_opt_in   INTEGER NOT NULL DEFAULT 0,
  onboarded      INTEGER NOT NULL DEFAULT 0,
  access_token   TEXT    NOT NULL,
  refresh_token  TEXT    NOT NULL,
  expires_at     INTEGER NOT NULL,              -- epoch seconds (as Strava sends it)
  last_sync_at   INTEGER,                       -- epoch ms
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activities (
  id              INTEGER PRIMARY KEY,          -- Strava activity id
  athlete_id      INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  name            TEXT    NOT NULL DEFAULT '',
  sport_type      TEXT    NOT NULL,
  start_date      INTEGER NOT NULL,             -- epoch ms
  distance        REAL    NOT NULL DEFAULT 0,   -- metres
  moving_time     INTEGER NOT NULL DEFAULT 0,   -- seconds
  fetched_at      INTEGER NOT NULL              -- epoch ms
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
-- Enforced by the database too, since concurrent Worker invocations can race.
CREATE UNIQUE INDEX IF NOT EXISTS targets_one_pending ON targets(status) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS targets_one_active  ON targets(status) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS target_votes (
  target_id   INTEGER NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  vote        TEXT    NOT NULL CHECK (vote IN ('agree', 'decline')),
  voted_at    INTEGER NOT NULL,
  PRIMARY KEY (target_id, athlete_id)
);
