// Rooms: separate groups in one app, each with its own code, board, target and winners.
// A Strava account can be in several rooms, with its own name and sharing choices in each
// (room_members). Only the owner creates rooms: `npm run room -- create "Name"` (scripts/room.js).
import crypto from 'node:crypto';
import { DEFAULT_SWEAT_TARGET } from './goal.js';

/** Room codes: letters and digits that are hard to mix up (no i, l, o, 0, 1). */
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
export const ROOM_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{2,31}$/;
export const ROOM_NAME_MAX = 40;

/** A new random room code, e.g. "k7mqtz". */
export function newRoomCode(length = 6) {
  const bytes = crypto.randomBytes(length);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

/** A room name: trimmed, single-spaced, at most ROOM_NAME_MAX characters, or '' if unusable. */
export function cleanRoomName(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, ROOM_NAME_MAX);
}

/**
 * SQL that creates a room with its starting target (DEFAULT_SWEAT_TARGET). Used by the app
 * (bootstrap, tests) and by scripts/room.js, which runs it through wrangler.
 */
export function createRoomStatements({ name, code, now = Date.now() }) {
  return [
    ['INSERT INTO rooms (name, invite_code, created_at) VALUES (?, ?, ?)', [name, code, now]],
    [`INSERT INTO targets (metric, value, sweat_value, proposed_by, status, created_at, decided_at, room_id)
      SELECT 'distance', ?, ?, NULL, 'active', ?, ?, id FROM rooms WHERE invite_code = ?`,
    [DEFAULT_SWEAT_TARGET, DEFAULT_SWEAT_TARGET, now, now, code]],
  ];
}

/** Creates a room and its starting target. Returns the room's id. */
export async function createRoom(db, { name, code }) {
  await db.batch(createRoomStatements({ name, code }).map(([sql, params]) => db.stmt(sql, ...params)));
  return (await db.one('SELECT id FROM rooms WHERE invite_code = ?', code)).id;
}

/**
 * Makes sure the INVITE_CODE room exists (optional, for a first deploy, the demo and tests).
 * The first room without a code (room 1 after migration 0009) takes it; otherwise a room is
 * created for it. Does nothing when the code is already a room's.
 */
export async function ensureBootstrapRoom(db, config) {
  const code = config.inviteCode?.trim().toLowerCase();
  if (!code) return;
  if (await db.one('SELECT 1 AS ok FROM rooms WHERE invite_code = ?', code)) return;
  const { changes } = await db.run(
    `UPDATE rooms SET invite_code = ?, name = COALESCE(?, name)
      WHERE id = (SELECT MIN(id) FROM rooms WHERE invite_code IS NULL)`, code, cleanRoomName(config.roomName) || null);
  if (!changes) await createRoom(db, { name: cleanRoomName(config.roomName) || 'Our room', code });
}

/** The room with this code (any case), or null. */
export async function roomByCode(db, code) {
  const c = String(code ?? '').trim();
  if (!c) return null;
  return db.one('SELECT id, name, invite_code FROM rooms WHERE invite_code = ?', c.toLowerCase());
}

/**
 * Adds an athlete to a room, if they aren't in it yet. They start with the name they last
 * picked (athletes.nickname), not sharing, and go through onboarding for this room.
 */
export async function joinRoom(db, athleteId, roomId) {
  await db.run(
    `INSERT INTO room_members (room_id, athlete_id, nickname, joined_at)
     SELECT ?, id, nickname, ? FROM athletes WHERE id = ?
     ON CONFLICT(room_id, athlete_id) DO NOTHING`, roomId, Date.now(), athleteId);
}

/**
 * Takes an athlete out of a room: their membership, their votes there, and that room's weekly
 * results and winners history for them. A proposal they made stays, as "Someone who left".
 */
export async function leaveRoom(db, athleteId, roomId) {
  await db.batch([
    db.stmt(`DELETE FROM target_votes WHERE athlete_id = ?
              AND target_id IN (SELECT id FROM targets WHERE room_id = ?)`, athleteId, roomId),
    db.stmt('UPDATE targets SET proposed_by = NULL WHERE room_id = ? AND proposed_by = ?', roomId, athleteId),
    db.stmt('DELETE FROM weekly_results WHERE room_id = ? AND athlete_id = ?', roomId, athleteId),
    db.stmt('DELETE FROM season_weeks WHERE room_id = ? AND athlete_id = ?', roomId, athleteId),
    db.stmt('UPDATE sessions SET room_id = NULL WHERE athlete_id = ? AND room_id = ?', athleteId, roomId),
    db.stmt('DELETE FROM room_members WHERE room_id = ? AND athlete_id = ?', roomId, athleteId),
  ]);
}

/**
 * Renames a room, by one of its members (anyone in it can). Returns the cleaned name, or ''
 * if it was empty after cleaning (nothing is changed then).
 */
export async function renameRoom(db, roomId, athleteId, raw) {
  const name = cleanRoomName(raw);
  if (!name) return '';
  await db.run('UPDATE rooms SET name = ?, renamed_by = ?, renamed_at = ? WHERE id = ?', name, athleteId, Date.now(), roomId);
  return name;
}

/**
 * The room a session is looking at, with the athlete's membership there: the session's room if
 * they're still in it, else the room they joined most recently. Null if they're in no room.
 */
export async function currentMembership(db, athleteId, preferredRoomId) {
  return db.one(
    `SELECT m.room_id AS roomId, m.nickname, m.share_opt_in, m.share_activities, m.onboarded, m.target_streak,
            r.name AS roomName, r.invite_code AS roomCode
       FROM room_members m JOIN rooms r ON r.id = m.room_id
      WHERE m.athlete_id = ?
      ORDER BY (m.room_id = ?) DESC, m.joined_at DESC, m.room_id DESC
      LIMIT 1`, athleteId, preferredRoomId ?? -1);
}

/** Every room an athlete is in, by name. */
export async function roomsOf(db, athleteId) {
  return db.all(
    `SELECT r.id, r.name FROM room_members m JOIN rooms r ON r.id = m.room_id
      WHERE m.athlete_id = ? ORDER BY r.name COLLATE NOCASE, r.id`, athleteId);
}
