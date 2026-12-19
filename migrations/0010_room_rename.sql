-- Any member can rename their room from the People screen. Keep who did it last, and when,
-- so People can say "Renamed by Sam". Only shown while that person is still in the room.
ALTER TABLE rooms ADD COLUMN renamed_by INTEGER;  -- athlete id, no foreign key: looked up in room_members
ALTER TABLE rooms ADD COLUMN renamed_at INTEGER;  -- epoch ms
