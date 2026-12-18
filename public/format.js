// Formatting and ranking helpers. Pure functions, shared by app.js and the tests.

export const METRICS = ['distance', 'movingTime'];

export function formatDistance(metres, locale) {
  const km = (metres || 0) / 1000;
  return `${km.toLocaleString(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} km`;
}

/** 18,420 s → "5h 07m". 3,599 s → "1h 00m". 2,880 s → "48m". Rounds to minutes first. */
export function formatDuration(seconds) {
  const totalMinutes = Math.round((seconds || 0) / 60);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${minutes}m`;
}

export function formatCount(n, locale) {
  return (n || 0).toLocaleString(locale);
}

export function formatMetric(metric, value, locale) {
  switch (metric) {
    case 'distance': return formatDistance(value, locale);
    case 'movingTime': return formatDuration(value);
    default: return formatCount(value, locale);
  }
}

/** Like formatMetric, but reads well inside a sentence ("2 activities"). */
function formatAmount(metric, value, locale) {
  if (metric === 'activities') return `${formatCount(value, locale)} ${value === 1 ? 'activity' : 'activities'}`;
  return formatMetric(metric, value, locale);
}

/**
 * Sorts entries highest first, ties by name, and adds `rank` (tied values share a rank)
 * and `share` (value ÷ leader's value, 0 to 1).
 */
export function rankEntries(entries, metric) {
  const sorted = [...entries].sort((a, b) =>
    (b[metric] - a[metric]) || a.nickname.localeCompare(b.nickname));
  const top = sorted[0]?.[metric] || 0;
  let rank = 0;
  return sorted.map((e, i) => {
    if (i === 0 || e[metric] !== sorted[i - 1][metric]) rank = i + 1;
    return { ...e, rank, share: top > 0 ? e[metric] / top : 0 };
  });
}

/** "You're 4.2 km behind Sam K.", "Leading by 3.1 km", "Tied with Alex T.", or null. */
export function gapLine(ranked, metric, locale) {
  const me = ranked.find((e) => e.isYou);
  if (!me || ranked.length < 2) return null;
  const mine = me[metric];
  const ahead = ranked.filter((e) => e[metric] > mine);
  if (ahead.length) {
    const next = ahead[ahead.length - 1];
    return `You're ${formatAmount(metric, next[metric] - mine, locale)} behind ${next.nickname}`;
  }
  if (mine === 0) return null;
  const tied = ranked.find((e) => !e.isYou && e[metric] === mine);
  if (tied) return `Tied with ${tied.nickname}`;
  const second = ranked.find((e) => !e.isYou);
  return `Leading by ${formatAmount(metric, mine - second[metric], locale)}`;
}

/** "Sam K." → "SK", "alex" → "A". */
export function initials(name) {
  const words = String(name).replace(/[^\p{L}\p{N}\s]/gu, '').trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words;
  return letters.map((w) => [...w][0]).join('').toUpperCase() || '?';
}

/** A stable hue from an entry's hex key. */
export function hueFromKey(key) {
  return parseInt(String(key).slice(0, 6), 16) % 360 || 0;
}

/** "14–20 Dec" for the week, in the leaderboard's time zone. */
export function weekRangeLabel(week, locale) {
  const start = new Date(week.start);
  const last = new Date(Date.parse(week.end) - 1);
  const fmt = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: week.timeZone });
  return typeof fmt.formatRange === 'function'
    ? fmt.formatRange(start, last)
    : `${fmt.format(start)} – ${fmt.format(last)}`;
}

/** "just now", "2 min ago", "3 h ago", "2 days ago". */
export function timeAgo(iso, now = Date.now()) {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 36) return `${h} h ago`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? 'day' : 'days'} ago`;
}

/** "Tue" for an activity, in the leaderboard's time zone. */
export function weekdayLabel(iso, timeZone, locale) {
  return new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone }).format(new Date(iso));
}

/** "10 km" for round values, "12.5 km" otherwise. */
export const formatKm = (metres) => (metres % 1000 === 0 ? `${metres / 1000} km` : `${(metres / 1000).toFixed(1)} km`);

/** The group target as text: "10 km run + 5 km walk", "10 km run", or "10 km" for an older combined target. */
export function formatGoal(goal) {
  if (!goal) return '';
  const parts = [];
  if (goal.run) parts.push(`${formatKm(goal.run)} run`);
  if (goal.walk) parts.push(`${formatKm(goal.walk)} walk`);
  if (goal.total) parts.push(formatKm(goal.total));
  return parts.join(' + ');
}

/** The parts of a target with your progress: [{ key, label, goal, done }]. */
export function goalParts(goal, you = { run: 0, walk: 0 }) {
  const out = [];
  if (goal?.run) out.push({ key: 'run', label: 'Run', goal: goal.run, done: you.run || 0 });
  if (goal?.walk) out.push({ key: 'walk', label: 'Walk', goal: goal.walk, done: you.walk || 0 });
  if (goal?.total) out.push({ key: 'total', label: 'Runs and walks', goal: goal.total, done: (you.run || 0) + (you.walk || 0) });
  return out;
}

/** 0..1 toward the whole target: each part counts up to its own goal. */
export function goalProgress(goal, you) {
  const parts = goalParts(goal, you);
  const sum = parts.reduce((n, p) => n + p.goal, 0);
  return sum ? parts.reduce((n, p) => n + Math.min(p.done, p.goal), 0) / sum : 0;
}
