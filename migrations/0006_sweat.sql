-- Sweat scoring (SWEAT.md): runs and walks score on one scale, from distance, moving time and
-- elevation gain. The group target becomes a number of Sweat per person per week.

-- Elevation gain (metres) for the Sweat formula. Rows saved before this fill in on the next sync.
ALTER TABLE activities ADD COLUMN elevation REAL NOT NULL DEFAULT 0;

-- Sweat per person per week. (metric and value are no longer read: kept for the old CHECK.)
ALTER TABLE targets ADD COLUMN sweat_value REAL NOT NULL DEFAULT 0;
-- Km targets don't convert to Sweat. A pending km proposal is dropped; a group that had a target
-- gets SWEAT.md's suggested weekly goal, 30 Sweat, and can vote on a new one from there.
DELETE FROM targets WHERE status = 'pending';
UPDATE targets
   SET metric = 'distance', value = 30, sweat_value = 30, run_value = 0, walk_value = 0, total_value = 0,
       decided_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE status = 'active';

-- The week's Sweat and target, for the Monday recap.
ALTER TABLE weekly_results ADD COLUMN sweat REAL NOT NULL DEFAULT 0;
ALTER TABLE weekly_results ADD COLUMN target_sweat REAL;
