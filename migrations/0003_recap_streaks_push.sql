-- Weekly recap, target streaks and push notifications.

-- Consecutive weeks this athlete hit the group target. Updated when a week closes.
ALTER TABLE athletes ADD COLUMN target_streak INTEGER NOT NULL DEFAULT 0;

-- Last week's totals, saved when the week closes (Monday 00:00 in LEADERBOARD_TZ), for the
-- "Last week" card. Kept for 2 days after the week ends, then deleted by the purge.
CREATE TABLE IF NOT EXISTS weekly_results (
  week_start    INTEGER NOT NULL,   -- epoch ms
  athlete_id    INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  shared        INTEGER NOT NULL,   -- 1 if they were sharing when the week closed
  distance      REAL    NOT NULL,   -- metres, runs and walks
  moving_time   INTEGER NOT NULL,   -- seconds
  activities    INTEGER NOT NULL,
  target_metric TEXT,               -- the group target that week, or NULL
  target_value  REAL,
  hit           INTEGER,            -- 1 or 0, NULL when there was no target
  PRIMARY KEY (week_start, athlete_id)
);

-- Web Push subscriptions, one per device that turned notifications on.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint    TEXT    PRIMARY KEY,  -- the push service URL (Apple, Google, Mozilla, Microsoft)
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  p256dh      TEXT    NOT NULL,     -- the device's public key (base64url)
  auth        TEXT    NOT NULL,     -- the device's auth secret (base64url)
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS push_by_athlete ON push_subscriptions(athlete_id);

-- When someone was last told that `by_id` passed them, so it's at most once every few hours.
CREATE TABLE IF NOT EXISTS overtake_notices (
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  by_id       INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  at          INTEGER NOT NULL,
  PRIMARY KEY (athlete_id, by_id)
);
