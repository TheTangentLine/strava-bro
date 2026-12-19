-- Several rooms in one app. A room is a group with its own code, board, target, winners and
-- streaks. One Strava account can be in several rooms, with its own name and sharing choices in
-- each. Rooms are created by the owner (npm run room -- create "Name"). Everything so far moves
-- into room 1. Its code is filled in from INVITE_CODE the first time someone signs in (see
-- ensureBootstrapRoom in src/rooms.js), so the old code keeps working.

CREATE TABLE IF NOT EXISTS rooms (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  invite_code  TEXT    UNIQUE COLLATE NOCASE,     -- the room code people join with; NULL until set
  created_at   INTEGER NOT NULL
);
INSERT INTO rooms (id, name, invite_code, created_at)
VALUES (1, 'Our room', NULL, CAST(strftime('%s', 'now') AS INTEGER) * 1000);

-- Who is in which room, with what they chose there. (athletes.nickname, share_opt_in,
-- share_activities, onboarded and target_streak are no longer read; athletes.nickname is the
-- name a new room starts you with.)
CREATE TABLE IF NOT EXISTS room_members (
  room_id           INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  athlete_id        INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  nickname          TEXT    NOT NULL,
  share_opt_in      INTEGER NOT NULL DEFAULT 0,
  share_activities  INTEGER NOT NULL DEFAULT 0,
  onboarded         INTEGER NOT NULL DEFAULT 0,
  target_streak     INTEGER NOT NULL DEFAULT 0,
  joined_at         INTEGER NOT NULL,             -- epoch ms
  PRIMARY KEY (room_id, athlete_id)
);
CREATE INDEX IF NOT EXISTS room_members_by_athlete ON room_members(athlete_id);
INSERT INTO room_members (room_id, athlete_id, nickname, share_opt_in, share_activities, onboarded, target_streak, joined_at)
SELECT 1, id, nickname, share_opt_in, share_activities, onboarded, target_streak, created_at FROM athletes;

-- Each room has its own target: at most one active and one pending per room.
ALTER TABLE targets ADD COLUMN room_id INTEGER NOT NULL DEFAULT 1;
DROP INDEX IF EXISTS targets_one_pending;
DROP INDEX IF EXISTS targets_one_active;
CREATE UNIQUE INDEX targets_one_pending ON targets(room_id) WHERE status = 'pending';
CREATE UNIQUE INDEX targets_one_active  ON targets(room_id) WHERE status = 'active';

-- The room this device is looking at, and the room a sign-in's code was for.
ALTER TABLE sessions ADD COLUMN room_id INTEGER;
ALTER TABLE pending_logins ADD COLUMN room_id INTEGER;

-- Last week's results, per room (the key gains room_id, so the table is rebuilt).
CREATE TABLE weekly_results_new (
  week_start    INTEGER NOT NULL,
  room_id       INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  athlete_id    INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  shared        INTEGER NOT NULL,   -- 1 if they were sharing in this room when the week closed
  distance      REAL    NOT NULL,   -- metres, runs and walks
  moving_time   INTEGER NOT NULL,   -- seconds
  activities    INTEGER NOT NULL,
  sweat         REAL    NOT NULL DEFAULT 0,
  target_sweat  REAL,               -- the room's target that week, or NULL
  hit           INTEGER,            -- 1 or 0, NULL when there was no target
  PRIMARY KEY (week_start, room_id, athlete_id)
);
INSERT INTO weekly_results_new (week_start, room_id, athlete_id, shared, distance, moving_time, activities, sweat, target_sweat, hit)
SELECT week_start, 1, athlete_id, shared, distance, moving_time, activities, sweat, target_sweat, hit FROM weekly_results;
DROP TABLE weekly_results;
ALTER TABLE weekly_results_new RENAME TO weekly_results;

-- Winners history, per room.
CREATE TABLE season_weeks_new (
  week_start  INTEGER NOT NULL,
  season      INTEGER NOT NULL,
  room_id     INTEGER NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  won         INTEGER NOT NULL,
  hit         INTEGER,
  PRIMARY KEY (week_start, room_id, athlete_id)
);
INSERT INTO season_weeks_new (week_start, season, room_id, athlete_id, won, hit)
SELECT week_start, season, 1, athlete_id, won, hit FROM season_weeks;
DROP TABLE season_weeks;
ALTER TABLE season_weeks_new RENAME TO season_weeks;
CREATE INDEX IF NOT EXISTS season_weeks_by_room ON season_weeks(room_id, week_start);
