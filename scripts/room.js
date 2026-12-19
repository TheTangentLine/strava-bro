#!/usr/bin/env node
// Manage rooms in the D1 database through wrangler. Only the owner runs this.
//
//   npm run room -- create "Run club"            new room with a random code and a 20 Sweat target
//   npm run room -- create "Run club" --code rc  choose the code yourself
//   npm run room -- list                         every room, its code and member count
//   npm run room -- rename <id or code> "New name"
//   npm run room -- code <id or code> <new code>  change a room's code (the old one stops working)
//
// Add --local to use the local database (wrangler dev) in place of the deployed one.
import { spawnSync } from 'node:child_process';
import { createRoomStatements, newRoomCode, cleanRoomName, ROOM_CODE_PATTERN } from '../src/rooms.js';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const [, value] = args.splice(i, 2);
  return value ?? '';
};
const local = args.includes('--local');
if (local) args.splice(args.indexOf('--local'), 1);
const chosenCode = flag('--code');
const [command, ...rest] = args;

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** A SQL literal: numbers as they are, null as NULL, text quoted with ' doubled. */
function literal(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return String(v);
  return `'${String(v).replaceAll("'", "''")}'`;
}

/** Fills the ? placeholders of a statement with literals (wrangler --command takes no params). */
function inline(sql, params) {
  let i = 0;
  const out = sql.replace(/\?/g, () => literal(params[i++]));
  if (i !== params.length) throw new Error('placeholder count mismatch');
  return out.replace(/\s+/g, ' ').trim();
}

function d1(sql) {
  const res = spawnSync('npx', ['wrangler', 'd1', 'execute', 'leaderboard', local ? '--local' : '--remote', '--json', '--command', sql], {
    encoding: 'utf8',
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_HIDE_BANNER: 'true' },
  });
  if (res.status !== 0) fail(`wrangler failed:\n${res.stderr || res.stdout}`);
  const out = JSON.parse(res.stdout);
  return out.flatMap((r) => r.results ?? []);
}

function checkCode(code) {
  if (!ROOM_CODE_PATTERN.test(code)) {
    fail('A room code is 3–32 lowercase letters, digits or dashes, starting with a letter or digit.');
  }
}

function create() {
  const name = cleanRoomName(rest[0]);
  if (!name) fail('Give the room a name: npm run room -- create "Run club"');
  const code = chosenCode === undefined ? newRoomCode() : chosenCode.trim().toLowerCase();
  checkCode(code);
  if (d1(`SELECT 1 AS taken FROM rooms WHERE invite_code = ${literal(code)}`).length) fail(`The code "${code}" is already a room's.`);
  d1(createRoomStatements({ name, code }).map(([sql, params]) => inline(sql, params)).join('; '));
  console.log(`Created "${name}". Room code: ${code}`);
  console.log('People sign in with this code, or add it from the Rooms screen if they are already in a room.');
}

function list() {
  const rows = d1(`SELECT r.id, r.name, r.invite_code AS code,
    (SELECT COUNT(*) FROM room_members m WHERE m.room_id = r.id) AS members,
    (SELECT sweat_value FROM targets t WHERE t.room_id = r.id AND t.status = 'active') AS target
    FROM rooms r ORDER BY r.id`);
  if (!rows.length) return console.log('No rooms yet.');
  for (const r of rows) {
    console.log(`${String(r.id).padStart(3)}  ${(r.code ?? '(no code yet)').padEnd(14)} ${r.name}  ·  ${r.members} member${r.members === 1 ? '' : 's'}${r.target ? `  ·  ${r.target} Sweat` : ''}`);
  }
}

/** SQL that picks a room by id ("3") or by code ("run-club"). */
function roomWhere(ref) {
  const r = String(ref ?? '').trim().toLowerCase();
  return /^\d+$/.test(r) ? `id = ${Number(r)}` : `invite_code = ${literal(r)}`;
}

function findRoom(ref) {
  const [room] = d1(`SELECT id, name, invite_code AS code FROM rooms WHERE ${roomWhere(ref)}`);
  if (!room) fail(`No room "${ref}". See: npm run room -- list`);
  return room;
}

function rename() {
  const name = cleanRoomName(rest[1]);
  if (!rest[0] || !name) fail('Usage: npm run room -- rename <id or code> "New name"');
  const room = findRoom(rest[0]);
  d1(`UPDATE rooms SET name = ${literal(name)} WHERE id = ${room.id}`);
  console.log(`Renamed "${room.name}" to "${name}".`);
}

function code() {
  const next = String(rest[1] ?? '').trim().toLowerCase();
  if (!rest[0] || !next) fail('Usage: npm run room -- code <id or code> <new code>');
  checkCode(next);
  const room = findRoom(rest[0]);
  if (d1(`SELECT 1 AS taken FROM rooms WHERE invite_code = ${literal(next)} AND id <> ${room.id}`).length) fail(`The code "${next}" is already a room's.`);
  d1(`UPDATE rooms SET invite_code = ${literal(next)} WHERE id = ${room.id}`);
  console.log(`"${room.name}" now has the room code ${next}. The old code stops working.`);
}

const commands = { create, list, rename, code };
if (!commands[command]) {
  fail('Usage: npm run room -- create "Name" [--code x] | list | rename <room> "Name" | code <room> <new code>\n'
    + '<room> is an id or a code from list. Add --local for the local database.');
}
commands[command]();
