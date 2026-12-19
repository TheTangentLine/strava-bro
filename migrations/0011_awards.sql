-- Awards belong to the Strava account, not to a room: earned once, kept for good.
CREATE TABLE awards (
  athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  award_id   TEXT    NOT NULL,   -- see public/award-list.js
  earned_at  INTEGER NOT NULL,   -- epoch ms
  seen_at    INTEGER,            -- NULL until they open Awards: the red number on the icon
  PRIMARY KEY (athlete_id, award_id)
);

-- Closed weeks in a row with 20 Sweat or more, and in a row without. Per account, whatever each
-- room's target is, so they're separate from room_members.target_streak.
ALTER TABLE athletes ADD COLUMN sweat_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE athletes ADD COLUMN sweat_misses INTEGER NOT NULL DEFAULT 0;
