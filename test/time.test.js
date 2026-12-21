import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentWeek, localWeek } from '../src/time.js';

const iso = (ms) => new Date(ms).toISOString();

test('Brisbane, Wed 16 Dec 2026 17:00 local', () => {
  const now = Date.parse('2026-12-16T07:00:00Z');
  const { start, end } = currentWeek('Australia/Brisbane', now);
  assert.equal(iso(start), '2026-12-13T14:00:00.000Z');
  assert.equal(iso(end), '2026-12-20T14:00:00.000Z');
});

test('Monday 00:00 local starts the new week, Sunday 23:59:59 is the old one', () => {
  const mondayMidnight = Date.parse('2026-12-13T14:00:00Z');
  assert.equal(iso(currentWeek('Australia/Brisbane', mondayMidnight).start), '2026-12-13T14:00:00.000Z');
  const sundayLate = mondayMidnight - 1000;
  const old = currentWeek('Australia/Brisbane', sundayLate);
  assert.equal(iso(old.start), '2026-12-06T14:00:00.000Z');
  assert.equal(iso(old.end), '2026-12-13T14:00:00.000Z');
});

test('Sydney week across the DST start (Sun 4 Oct 2026)', () => {
  const now = Date.parse('2026-10-01T02:00:00Z'); // Thu 1 Oct, 12:00 AEST
  const { start, end } = currentWeek('Australia/Sydney', now);
  assert.equal(iso(start), '2026-09-27T14:00:00.000Z');
  assert.equal(iso(end), '2026-10-04T13:00:00.000Z');
});

test('Sydney, the Sunday after DST started is still in that week', () => {
  const now = Date.parse('2026-10-04T12:00:00Z'); // Sun 4 Oct, 23:00 AEDT
  const { start, end } = currentWeek('Australia/Sydney', now);
  assert.equal(iso(start), '2026-09-27T14:00:00.000Z');
  assert.equal(iso(end), '2026-10-04T13:00:00.000Z');
});

test('UTC and a zone west of UTC', () => {
  const now = Date.parse('2026-12-16T07:00:00Z'); // Wednesday
  assert.equal(iso(currentWeek('UTC', now).start), '2026-12-14T00:00:00.000Z');
  // New York: Tue 15 Dec 2026 02:00 local → week starts Mon 14 Dec 00:00 EST (05:00Z)
  assert.equal(iso(currentWeek('America/New_York', Date.parse('2026-12-15T07:00:00Z')).start), '2026-12-14T05:00:00.000Z');
});

test('localWeek: Monday 00:00 to Monday 00:00 around a wall-clock time', () => {
  const monday = Date.parse('2026-12-14T00:00:00Z');
  for (const t of ['2026-12-14T00:00:00Z', '2026-12-16T12:00:00Z', '2026-12-20T23:59:59Z']) {
    assert.deepEqual(localWeek(Date.parse(t)), { start: monday, end: monday + 7 * 86_400_000 }, t);
  }
  assert.equal(iso(localWeek(monday - 1).start), '2026-12-07T00:00:00.000Z');
});
