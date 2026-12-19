// Sweat scoring (SWEAT.md) and the group target, which is a number of Sweat per person per week.
//
// Per activity: Sweat = 12·D²/T · (1 + H/(200·D)), with D in km, T in minutes and H the
// elevation gain in metres. 1 km walked at pace 12 is 1 Sweat; 1 km run at pace 6 is 2.
// In stored units (d metres, t seconds, e metres) that is 720·d·(d + 5·e) / (1,000,000·t).
// A week's Sweat is the sum over its activities.
//
// Two settings differ from SWEAT.md v1.0 (see "In this app" there):
// - Elevation weight λ = 5, not 10: climbing data is noisy, so hills count half as much.
// - An activity averaging over 25 km/h scores 0: faster than anyone runs, so it's a car, bus
//   or bike ride with the watch left on. Its distance and time still count on those tabs.

/** Average speeds above this (km/h) score no Sweat. */
export const MAX_SWEAT_KMH = 25;

/** Too fast to be a run or walk: over MAX_SWEAT_KMH on average. */
export const tooFast = ({ distance = 0, movingTime = 0 }) => distance * 3.6 > MAX_SWEAT_KMH * movingTime;

/** One activity's Sweat. 0 when there's no moving time, or it's too fast. */
export function activitySweat({ distance = 0, movingTime = 0, elevation = 0 }) {
  if (!(movingTime > 0) || !(distance > 0) || tooFast({ distance, movingTime })) return 0;
  return (720 * distance * (distance + 5 * Math.max(0, elevation))) / (1_000_000 * movingTime);
}

/** SQL for one activity's Sweat from an `activities` alias. Same formula as activitySweat. */
export function sweatSql(alias = 'act') {
  return `(CASE WHEN ${alias}.moving_time > 0 AND ${alias}.distance > 0
                 AND ${alias}.distance * 3.6 <= ${MAX_SWEAT_KMH} * ${alias}.moving_time
            THEN 720.0 * ${alias}.distance * (${alias}.distance + 5.0 * MAX(${alias}.elevation, 0))
                 / (1000000.0 * ${alias}.moving_time)
            ELSE 0 END)`;
}

/** The weekly target a new room starts with (migrations/0008_default_target.sql). */
export const DEFAULT_SWEAT_TARGET = 20;

/** { sweat } from a targets row, or null. */
export function goalFromRow(row) {
  if (!row || !(row.sweat_value > 0)) return null;
  return { sweat: row.sweat_value };
}

// Sums of floats: 29.9999999 counts as 30.
const EPSILON = 1e-6;

/** Did someone with this much Sweat hit the goal? */
export function goalHit(goal, { sweat = 0 }) {
  return !!goal && sweat + EPSILON >= goal.sweat;
}

/** Sweat to one decimal, never rounded up: 29.96 → "29.9", so "30" always means the target is hit. */
export const formatSweat = (n) => `${(Math.floor((n || 0) * 10 + EPSILON) / 10).toFixed(1)} Sweat`;

/** "30 Sweat". */
export function describeGoal(goal) {
  return goal ? `${goal.sweat} Sweat` : '';
}
