-- Targets become distance only, split into a run part and a walk part ("10 km run + 5 km walk"):
-- you hit it by doing both. A target agreed before this change (runs and walks together) keeps
-- working as a combined total until the group agrees a new one. Time targets are dropped.
ALTER TABLE targets ADD COLUMN run_value   REAL NOT NULL DEFAULT 0;  -- metres of running, per person per week
ALTER TABLE targets ADD COLUMN walk_value  REAL NOT NULL DEFAULT 0;  -- metres of walking (walks and hikes)
ALTER TABLE targets ADD COLUMN total_value REAL NOT NULL DEFAULT 0;  -- older targets only: runs and walks together
UPDATE targets SET total_value = value WHERE metric = 'distance';
DELETE FROM targets WHERE metric = 'movingTime';

-- The week's target, as it was, for the Monday recap.
ALTER TABLE weekly_results ADD COLUMN target_run   REAL;
ALTER TABLE weekly_results ADD COLUMN target_walk  REAL;
ALTER TABLE weekly_results ADD COLUMN target_total REAL;
UPDATE weekly_results SET target_run = 0, target_walk = 0, target_total = target_value WHERE target_metric = 'distance';
