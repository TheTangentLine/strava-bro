// Weeks and time zones. A week runs from Monday 00:00 local to the next Monday 00:00 local.

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const A_MONDAY = Date.UTC(1970, 0, 5);

/** The week around a wall-clock time written as if it were UTC, in the same form. */
export function localWeek(localMs) {
  const start = A_MONDAY + Math.floor((localMs - A_MONDAY) / WEEK_MS) * WEEK_MS;
  return { start, end: start + WEEK_MS };
}

const formatters = new Map();

function formatter(timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      weekday: 'short',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Local calendar fields for an instant in a time zone. */
export function localParts(timeZone, instant) {
  const out = {};
  for (const { type, value } of formatter(timeZone).formatToParts(new Date(instant))) {
    if (type === 'weekday') out.weekday = WEEKDAYS[value];
    else if (type !== 'literal') out[type] = Number(value);
  }
  return out;
}

/** The zone's offset from UTC, in ms, at an instant (positive east of UTC). */
export function offsetMs(timeZone, instant) {
  const p = localParts(timeZone, instant);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

/** Converts a local wall-clock time (given as if it were UTC ms) to a real UTC instant. */
function localToUtc(timeZone, localMs) {
  const first = localMs - offsetMs(timeZone, localMs);
  // Recompute once at the guessed instant, which handles daylight-saving changes.
  return localMs - offsetMs(timeZone, first);
}

/**
 * Returns { start, end } as UTC instants for the week containing `now` in one time zone.
 * (The app itself uses src/week.js. This is for the demo and the tests.)
 */
export function currentWeek(timeZone, now = Date.now()) {
  const p = localParts(timeZone, now);
  const daysSinceMonday = (p.weekday + 6) % 7;
  const startLocal = Date.UTC(p.year, p.month - 1, p.day - daysSinceMonday);
  const endLocal = Date.UTC(p.year, p.month - 1, p.day - daysSinceMonday + 7);
  return { start: localToUtc(timeZone, startLocal), end: localToUtc(timeZone, endLocal) };
}
