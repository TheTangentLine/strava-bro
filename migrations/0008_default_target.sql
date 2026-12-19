-- A new room starts with a weekly target of 20 Sweat (DEFAULT_SWEAT_TARGET in src/goal.js), which
-- the group can change by majority vote. Only when there's no active target yet: a room that
-- already has one keeps it. Since each database is one room, this runs once, when it's created.
INSERT INTO targets (metric, value, sweat_value, proposed_by, status, created_at, decided_at)
SELECT 'distance', 20, 20, NULL, 'active',
       CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000
 WHERE NOT EXISTS (SELECT 1 FROM targets WHERE status = 'active');
