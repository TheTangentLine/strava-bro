// The group target's shape: a run distance and a walk distance per person per week (metres),
// either of which can be 0. You hit it by doing both. `total` is only set on a target agreed
// before targets were split: runs and walks together.
import { SPORT_GROUPS } from './leaderboard.js';

/** { run, walk, total } from a targets row (run_value, walk_value, total_value), or null. */
export function goalFromRow(row) {
  if (!row) return null;
  return { run: row.run_value || 0, walk: row.walk_value || 0, total: row.total_value || 0 };
}

/** Did someone with these run and walk distances hit the goal? */
export function goalHit(goal, { runDistance = 0, walkDistance = 0 }) {
  if (!goal) return false;
  return runDistance >= goal.run && walkDistance >= goal.walk && runDistance + walkDistance >= goal.total;
}

const km = (m) => (m % 1000 === 0 ? `${m / 1000} km` : `${(m / 1000).toFixed(1)} km`);

/** "10 km run + 5 km walk", "10 km run", "5 km walk" or (older targets) "10 km". */
export function describeGoal(goal) {
  if (!goal) return '';
  const parts = [];
  if (goal.run) parts.push(`${km(goal.run)} run`);
  if (goal.walk) parts.push(`${km(goal.walk)} walk`);
  if (goal.total) parts.push(km(goal.total));
  return parts.join(' + ');
}

/** SQL for one athlete's run and walk distance, from an `activities` alias. Constants only. */
export function runWalkColumns(alias = 'act') {
  const list = (types) => types.map((t) => `'${t}'`).join(', ');
  return `COALESCE(SUM(CASE WHEN ${alias}.sport_type IN (${list(SPORT_GROUPS.run)}) THEN ${alias}.distance END), 0) AS runDistance,
          COALESCE(SUM(CASE WHEN ${alias}.sport_type IN (${list(SPORT_GROUPS.walk)}) THEN ${alias}.distance END), 0) AS walkDistance`;
}
