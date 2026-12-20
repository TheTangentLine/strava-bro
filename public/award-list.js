// Every award, easiest first. Used by the app and by the server (src/awards.js), so it has no
// imports. The models are in awards.js.
//   tier    the base it stands on: easy (wood), tricky (stone), brutal (black lacquer)
//   from    what it's worked out from: 'week' (weekly totals and wins) or 'activity' (one
//           person's activities). Friends see each other's under the matching sharing switch.
//   hint    secret awards: shown in place of the name and rule until you earn it
//   plate   shorter text for the brass plate
export const AWARDS = [
  { id: 'first-sweat', name: 'First Sweat', tier: 'easy', from: 'week', how: 'Get 20 Sweat in a week.' },
  { id: 'snail', name: 'Snail Mail', tier: 'easy', from: 'activity', how: 'Walk 10 km in one go.' },
  { id: 'rooster', name: 'Up Before the Rooster', plate: 'BEFORE THE ROOSTER', tier: 'easy', from: 'activity', how: 'Start a run before 5:30 am.' },
  { id: 'twins', name: 'Twins', tier: 'easy', from: 'activity', hint: 'It takes two.', how: 'Run or walk with a friend from your room. Strava has to list it as a group activity.' },
  { id: 'mvp', name: 'MVP', tier: 'tricky', from: 'week', how: 'Win a week (the most Sweat) in a room with 5 or more people sharing.' },
  { id: 'mountain', name: 'Hill Yes', tier: 'tricky', from: 'activity', how: 'Climb 500 m in one week.' },
  { id: 'half', name: 'Almost GOAT', tier: 'tricky', from: 'activity', how: 'Run a half marathon: 21.1 km in one run.' },
  { id: 'ghost', name: 'Back From the Dead', plate: 'BACK FROM THE DEAD', tier: 'tricky', from: 'week', hint: 'We thought we lost you.', how: 'Get 20 Sweat after missing it two weeks in a row.' },
  { id: 'whisker', name: 'By a Whisker', tier: 'tricky', from: 'activity', hint: 'Cutting it fine, aren\u2019t you?', how: 'Get 20 Sweat in a week, with 70% or more of it at the weekend.' },
  { id: 'well-done', name: 'Well Done', tier: 'tricky', from: 'week', hint: 'Overcook it.', how: 'Get 150% of your room\u2019s target in a week.' },
  { id: 'pace-five', name: 'Sub 5', tier: 'brutal', from: 'activity', how: 'Run 5 km or more at pace 5 or faster.' },
  { id: 'pool-party', name: 'Pool Party', tier: 'brutal', from: 'week', how: 'Get 20 Sweat five weeks in a row.' },
  { id: 'potato', name: 'Bare Minimum', tier: 'brutal', from: 'week', hint: 'Do just enough. Then do it again.', how: 'Finish five weeks in a row between 20.0 and 20.9 Sweat.' },
  { id: 'three-peat', name: 'Three-peat', tier: 'brutal', from: 'week', how: 'Win three weeks in a row, with 5 or more people sharing.' },
  { id: 'traveller', name: 'The Traveller', tier: 'brutal', from: 'activity', how: 'Get 20 Sweat in a week in 3 different countries, however long it takes.' },
  { id: 'goat', name: 'GOAT', tier: 'brutal', from: 'activity', how: 'Run a full marathon: 42.2 km in one run.' },
];

/** The levels, in the order the shelf shows them. */
export const TIERS = [['easy', 'Easy'], ['tricky', 'Tricky'], ['brutal', 'Brutal']];
