-- For the awards Twins and The Traveller. No coordinates are read or stored.
-- The country comes from the activity's time zone (src/countries.js); NULL when it doesn't say.
ALTER TABLE activities ADD COLUMN country TEXT;
-- 1 if Strava lists it as a group activity (athlete_count over 1).
ALTER TABLE activities ADD COLUMN together INTEGER NOT NULL DEFAULT 0;

-- Countries where someone got 20 Sweat in a week, until they have 3: then they're deleted.
CREATE TABLE award_countries (
  athlete_id INTEGER NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
  country    TEXT    NOT NULL,   -- ISO 3166 code
  PRIMARY KEY (athlete_id, country)
);
