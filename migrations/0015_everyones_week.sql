-- Everyone gets Monday to Sunday on their own clock, and the week closes when Sunday is over for
-- the person furthest behind. See src/week.js.

-- Seconds from UTC at their latest run or walk (Brisbane: 36000). NULL until Strava has said.
ALTER TABLE athletes ADD COLUMN utc_offset INTEGER;
UPDATE athletes SET utc_offset =
  (SELECT a.utc_offset FROM activities a WHERE a.athlete_id = athletes.id AND a.utc_offset IS NOT NULL
    ORDER BY a.start_date DESC LIMIT 1);

-- A week used to be stored as the instant it began in the board's time zone. Now it's Monday
-- 00:00 as a wall-clock time written as if it were UTC, the same for everyone: round to the
-- nearest one. (345600000 is Monday 5 January 1970, 604800000 is a week.)
UPDATE weekly_results SET week_start = 345600000 + 604800000 * CAST(ROUND((week_start - 345600000) / 604800000.0) AS INTEGER);
UPDATE season_weeks   SET week_start = 345600000 + 604800000 * CAST(ROUND((week_start - 345600000) / 604800000.0) AS INTEGER);
UPDATE app_state SET value = CAST(345600000 + 604800000 * CAST(ROUND((CAST(value AS INTEGER) - 345600000) / 604800000.0) AS INTEGER) AS TEXT)
 WHERE key = 'recap_week';
