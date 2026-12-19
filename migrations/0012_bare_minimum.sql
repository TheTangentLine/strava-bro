-- Bare Minimum takes five closed weeks in a row between 20.0 and 20.9 Sweat: count them.
ALTER TABLE athletes ADD COLUMN bare_streak INTEGER NOT NULL DEFAULT 0;
