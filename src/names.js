// Nickname helpers.

export const NICKNAME_MAX = 24;

/** "Sam" + "Kim" → "Sam K.". Missing last name → "Sam". Nothing → "Athlete". */
export function defaultNickname(firstname, lastname) {
  const first = collapse(firstname);
  const last = collapse(lastname);
  let name = first && last ? `${first} ${[...last][0].toUpperCase()}.` : first || 'Athlete';
  if ([...name].length > NICKNAME_MAX) name = [...name].slice(0, NICKNAME_MAX).join('').trim();
  return name;
}

/** Trims, collapses inner whitespace, and returns null unless 1 to 24 characters. */
export function cleanNickname(value) {
  if (typeof value !== 'string') return null;
  const name = collapse(value);
  const length = [...name].length;
  return length >= 1 && length <= NICKNAME_MAX ? name : null;
}

function collapse(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}
