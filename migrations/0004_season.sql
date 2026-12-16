-- Season standings: who won each week and who hit the target, for everyone who shared that week.
-- Two flags per person per week, nothing from Strava beyond that. Disconnecting deletes your rows.
CREATE TABLE IF NOT EXISTS season_weeks (
  week_start  INTEGER NOT NULL,                       -- epoch ms, Monday 00:00 in LEADERBOARD_TZ
  season      INTEGER NOT NULL,                       -- the calendar year the week starts in
  athlete_id  INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  won         INTEGER NOT NULL,                       -- 1 if they had the most distance (ties all win)
  hit         INTEGER,                                -- 1 or 0, NULL when there was no target
  PRIMARY KEY (week_start, athlete_id)
);
CREATE INDEX IF NOT EXISTS season_weeks_by_season ON season_weeks(season);
