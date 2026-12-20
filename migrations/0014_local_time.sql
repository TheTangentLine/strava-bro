-- How far the place an activity started in is from UTC, in seconds (Brisbane: 36000), so awards
-- about the time of day use the runner's own clock, not the board's. NULL when Strava doesn't say.
ALTER TABLE activities ADD COLUMN utc_offset INTEGER;
