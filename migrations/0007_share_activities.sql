-- A second, separate opt-in: show my activity list (day, sport, distance, time, climb, Sweat;
-- never titles) to people in the group who have turned it on too. Off for everyone to start.
-- It only applies while share_opt_in is also on.
ALTER TABLE athletes ADD COLUMN share_activities INTEGER NOT NULL DEFAULT 0;
