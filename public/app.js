// The Home Screen web app. Plain ES module, no framework, no build step.
// See docs/03-web-app.md for the screens and how the app moves between them.
import {
  formatMetric, formatDistance, formatDuration, formatCount,
  rankEntries, gapLine, initials, hueFromKey, weekRangeLabel, timeAgo, weekdayLabel, resetLabel,
  formatGoal, goalProgress, formatSweat,
} from './format.js';
import { AWARDS, TIERS } from './award-list.js';

const METRICS = [
  ['sweat', 'Sweat'],
  ['distance', 'Distance'],
  ['movingTime', 'Time'],
];
const SPORTS = [
  ['all', 'All'],
  ['run', 'Run'],
  ['walk', 'Walk'],
];
const SPORT_NOUNS = { all: 'runs or walks', run: 'runs', walk: 'walks' };
const CONNECTING_TTL_MS = 15 * 60 * 1000;
const STALE_MS = 60 * 1000;

const root = document.getElementById('app');

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
  remove: (k) => { try { localStorage.removeItem(k); } catch { /* private mode */ } },
};

const state = {
  screen: null,
  me: null,
  board: null,
  boardLoadedAt: 0,
  boardError: null,
  syncing: false,
  metric: METRICS.some(([m]) => m === store.get('board-metric')) ? store.get('board-metric') : 'sweat',
  sport: SPORTS.some(([s]) => s === store.get('sport')) ? store.get('sport') : 'all',
};

let leaveScreen = null; // cleanup for the current screen (stops polling)
let boardRequest = 0;

// ---------- 3D (optional: the app works without WebGL) ----------

const scene3d = import('./scene.js').catch(() => null);
let awardStudio = null; // the 3D view of an award, made the first time one opens
const podiumHost = document.createElement('div'); // kept across renders so its WebGL context survives
podiumHost.className = 'podium-stage';
podiumHost.setAttribute('aria-hidden', 'true');
let podium = null;
let background = null;

/** Moves the runner in the background to your progress toward the weekly target. */
function setTrailProgress(board) {
  const t = board?.target?.active;
  background?.setProgress(t ? goalProgress(t, t.you) : null);
}

scene3d.then((m) => {
  const canvas = document.getElementById('scene');
  if (!m || !canvas) return;
  try {
    m.setMotionPreference(store.get('motion') || 'on');
    background = m.startBackground(canvas);
    setTrailProgress(state.board);
    document.documentElement.classList.add('has-3d');
  } catch { /* no WebGL: the CSS gradient stays */ }
});

async function updatePodium(values, youPlace, target = null) {
  const m = await scene3d;
  if (!m) return;
  try {
    podium ??= m.createPodium(podiumHost);
    podium.update(values, youPlace, target);
  } catch {
    podiumHost.closest('.podium')?.classList.add('no-3d');
  }
}

// ---------- Helpers ----------

/** Builds DOM safely: text always goes through textContent, never innerHTML. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'vars') for (const [name, v] of Object.entries(value)) el.style.setProperty(name, v);
    else if (key in el && typeof value !== 'string') el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function show(screen, ...nodes) {
  leaveScreen?.();
  leaveScreen = null;
  state.screen = screen;
  root.replaceChildren(...nodes);
}

async function api(path, { method = 'GET', body, handle401 = false } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !handle401 && !path.startsWith('/auth/')) {
    state.me = null;
    state.board = null;
    renderJoin();
    throw Object.assign(new Error('Signed out'), { status: 401, handled: true });
  }
  if (res.status === 409 && data?.code === 'no-room') {
    if (state.me) state.me = { ...state.me, room: null, rooms: [] };
    state.board = null;
    renderRooms();
    throw Object.assign(new Error(data.error), { status: 409, handled: true });
  }
  if (!res.ok) {
    throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { status: res.status, data });
  }
  return data;
}

const isNetworkError = (err) => err instanceof TypeError || !navigator.onLine;

function toast(message) {
  document.querySelector('.toast')?.remove();
  const el = h('div', { class: 'toast', role: 'status' }, message);
  document.body.append(el);
  setTimeout(() => el.remove(), 2600);
}

const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => navigator.standalone === true
  || matchMedia('(display-mode: standalone)').matches;

// ---------- Boot ----------

async function boot() {
  show('boot', h('div', { class: 'center' }, h('div', { class: 'spinner', role: 'status', 'aria-label': 'Loading' })));
  let me;
  try {
    me = await api('/api/me', { handle401: true });
  } catch (err) {
    if (err.status === 401) {
      const at = Number(store.get('connectingAt'));
      if (at && Date.now() - at < CONNECTING_TTL_MS) return renderConnecting();
      store.remove('connectingAt');
      return renderJoin();
    }
    return renderError(err);
  }
  store.remove('connectingAt');
  enterRoom(me);
}

/** Shows the current room: the Rooms screen if there is none, its welcome if new here, else its board. */
function enterRoom(me) {
  state.me = me;
  state.board = null;
  boardRequest++; // drop a board still loading for the room we left
  if (!me.room) return renderRooms();
  if (!me.onboarded) return renderOnboard();
  renderBoard();
  loadBoard();
}

// ---------- 1. Join ----------

function renderJoin(message = '') {
  const showInstallHint = isIOS && !isStandalone() && !store.get('hideInstallHint');
  const input = h('input', {
    id: 'invite',
    name: 'invite',
    type: 'text',
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: 'false',
    enterkeyhint: 'go',
    value: store.get('inviteCode') || '',
    placeholder: 'blue-otter-42',
  });
  const error = h('p', { class: 'error', role: 'alert' }, message);
  const button = h('button', { class: 'strava-connect', type: 'submit' },
    h('img', { src: '/brand/btn_strava_connect_with_orange.svg', alt: 'Connect with Strava', width: '237', height: '48' }));

  async function onSubmit(e) {
    e.preventDefault();
    button.disabled = true;
    error.textContent = '';
    const inviteCode = input.value.trim();
    if (inviteCode) store.set('inviteCode', inviteCode);
    try {
      const { url } = await api('/auth/start', { method: 'POST', body: inviteCode ? { inviteCode } : {} });
      store.set('connectingAt', String(Date.now()));
      location.href = url;
    } catch (err) {
      error.textContent = isNetworkError(err) ? "You're offline. Check your connection and try again." : err.message;
      button.disabled = false;
    }
  }

  const hint = showInstallHint && h('div', { class: 'card hint' },
    h('p', null, h('strong', null, 'Install it first. '),
      'Tap ', h('span', { class: 'share-icon', 'aria-label': 'Share' }), ' Share, then ',
      h('strong', null, 'Add to Home Screen'), '. Open the app from your Home Screen and sign in there.'),
    h('button', {
      class: 'link small',
      type: 'button',
      onclick: (e) => { store.set('hideInstallHint', '1'); e.currentTarget.closest('.hint').remove(); },
    }, 'Hide this'));

  show('join', h('main', { class: 'screen join' },
    h('header', { class: 'hero' },
      h('img', { class: 'hero-icon', src: '/icons/icon-192.png', alt: '', width: '64', height: '64' }),
      h('h1', null, 'Weekly Leaderboard'),
      h('p', { class: 'muted' }, "This week's running and walking distance and time, with your friends. Resets every Monday.")),
    hint,
    h('form', { class: 'card stack', onsubmit: onSubmit },
      h('label', { for: 'invite' }, 'Room code ', h('span', { class: 'muted small' }, '(only needed the first time)')),
      input,
      error,
      button),
    h('p', { class: 'muted small center-text' },
      "You'll be asked to let this app read your activities. Only runs and walks visible to Everyone or Followers count.")));
}

// ---------- 2. Connecting ----------

function renderConnecting() {
  let busy = false;
  async function pollStatus() {
    if (busy || state.screen !== 'connecting') return;
    busy = true;
    try {
      const { status } = await api('/auth/status');
      if (state.screen !== 'connecting') return;
      if (status === 'done') {
        store.remove('connectingAt');
        boot();
      } else if (status === 'expired' || status === 'none') {
        store.remove('connectingAt');
        renderJoin("That sign-in didn't finish. Try again.");
      }
    } catch {
      // Offline or a hiccup: keep waiting.
    } finally {
      busy = false;
    }
  }

  show('connecting', h('main', { class: 'screen center' },
    h('div', { class: 'card stack center-text' },
      h('div', { class: 'spinner', role: 'status', 'aria-label': 'Waiting for Strava' }),
      h('h2', null, 'Finish in Strava'),
      h('p', { class: 'muted' }, 'If it opened somewhere else, come back here when you’re done.'),
      h('button', {
        class: 'button secondary',
        type: 'button',
        onclick: () => { store.remove('connectingAt'); renderJoin(); },
      }, 'Start again'))));

  const timer = setInterval(() => document.visibilityState === 'visible' && pollStatus(), 2000);
  const onVisible = () => document.visibilityState === 'visible' && pollStatus();
  document.addEventListener('visibilitychange', onVisible);
  leaveScreen = () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onVisible);
  };
  pollStatus();
}

// ---------- 3. Onboarding ----------

function renderOnboard() {
  const name = h('input', {
    id: 'nickname', type: 'text', maxlength: '24', required: true, autocomplete: 'nickname',
    value: state.me?.nickname || '', enterkeyhint: 'done',
  });
  const share = h('input', { id: 'share', type: 'checkbox', checked: state.me?.shareOptIn === true });
  const error = h('p', { class: 'error', role: 'alert' });
  const save = h('button', { class: 'button', type: 'submit' }, 'Save');

  async function onSubmit(e) {
    e.preventDefault();
    save.disabled = true;
    error.textContent = '';
    try {
      state.me = await api('/api/me', { method: 'POST', body: { nickname: name.value, shareOptIn: share.checked } });
      state.board = null;
      renderBoard();
      loadBoard();
    } catch (err) {
      if (err.handled) return;
      error.textContent = isNetworkError(err) ? "You're offline. Try again in a moment." : err.message;
      save.disabled = false;
    }
  }

  show('onboard', h('main', { class: 'screen' },
    h('header', { class: 'hero' },
      h('h1', null, state.me?.room ? `Welcome to ${state.me.room.name}` : "You're in"),
      h('p', { class: 'muted' }, (state.me?.rooms?.length ?? 0) > 1
        ? 'Two quick choices for this room. Your other rooms keep their own.'
        : 'Two quick choices.')),
    h('form', { class: 'card stack', onsubmit: onSubmit },
      h('label', { for: 'nickname' }, 'Name on the leaderboard'),
      name,
      shareControl(share),
      h('p', { class: 'muted small' }, "If you don't share, you'll only see your own totals."),
      error,
      save)));
}

function shareControl(checkbox) {
  return h('div', { class: 'share' },
    h('label', { class: 'check', for: checkbox.id }, checkbox, h('span', null, 'Show my weekly totals to the group')),
    h('p', { class: 'muted small' },
      'Your run and walk distance, moving time, Sweat score and number of activities for this week. No maps, routes, heart rate or activity details. You can turn this off any time.'));
}

// ---------- 4. Leaderboard ----------

async function loadBoard() {
  const id = ++boardRequest;
  state.boardError = null;
  try {
    const board = await api(`/api/leaderboard?sport=${encodeURIComponent(state.sport)}`);
    if (id !== boardRequest) return;
    state.board = board;
    state.boardLoadedAt = Date.now();
    setTrailProgress(board);
  } catch (err) {
    if (err.handled || id !== boardRequest) return;
    if (!state.board) return renderError(err);
    state.boardError = isNetworkError(err) ? "You're offline. Showing what was loaded earlier." : err.message;
  }
  if (state.screen === 'board') renderBoard();
}

async function refresh() {
  if (state.syncing) return;
  state.syncing = true;
  renderBoard();
  try {
    await api('/api/sync', { method: 'POST', body: {} });
    toast('Updated from Strava.');
  } catch (err) {
    if (err.handled) return;
    if (err.status === 429) toast('Already up to date.');
    else toast(isNetworkError(err) ? "You're offline." : err.message);
  } finally {
    state.syncing = false;
  }
  await loadBoard();
}

function renderBoard() {
  const b = state.board;
  const header = h('header', { class: 'board-header' },
    h('div', { class: 'title' },
      state.me?.room && h('button', {
        class: 'room-switch', type: 'button', 'aria-label': `Room: ${state.me.room.name}. Switch or join rooms`, onclick: renderRooms,
      }, h('span', { class: 'room-switch-name' }, state.me.room.name), h('span', { class: 'room-switch-mark', 'aria-hidden': 'true' }, '\u25BE')),
      h('h1', null, 'This week'),
      b && h('span', { class: 'muted' }, weekRangeLabel(b.week))),
    h('div', { class: 'actions' },
      h('button', {
        class: `icon-button${state.syncing ? ' spinning' : ''}`,
        type: 'button',
        'aria-label': 'Refresh from Strava',
        disabled: state.syncing,
        onclick: refresh,
      }, '↻'),
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Weekly winners', onclick: renderHistory }, calendarIcon()),
      h('button', {
        class: 'icon-button', type: 'button', onclick: renderAwards,
        'aria-label': b?.newAwards ? `Awards, ${b.newAwards} new` : 'Awards',
      }, trophyIcon(), b?.newAwards > 0 && h('span', { class: 'badge', 'aria-hidden': 'true' }, b.newAwards)),
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'People in the group', onclick: renderMembers }, peopleIcon()),
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Settings', onclick: renderSettings }, '⚙')));

  const tabs = h('nav', { class: 'tabs three', 'aria-label': 'Metric' },
    METRICS.map(([value, label]) => h('button', {
      type: 'button',
      class: 'tab',
      'aria-pressed': String(state.metric === value),
      onclick: () => {
        state.metric = value;
        store.set('board-metric', value);
        renderBoard();
      },
    }, label)));

  const chips = h('nav', { class: 'chips', 'aria-label': 'Sport' },
    SPORTS.map(([value, label]) => h('button', {
      type: 'button',
      class: 'chip',
      'aria-pressed': String(state.sport === value),
      onclick: () => {
        if (state.sport === value) return;
        state.sport = value;
        store.set('sport', value);
        loadBoard();
        renderBoard();
      },
    }, label)));

  const body = !b
    ? [h('div', { class: 'card center' }, h('div', { class: 'spinner', role: 'status', 'aria-label': 'Loading' }))]
    : [
      state.boardError && h('p', { class: 'error card' }, state.boardError),
      recapCard(b),
      targetCard(b),
      b.sharing ? standings(b) : notSharing(b),
      myActivities(b),
      footer(b),
    ];

  const chipScroll = root.querySelector('.chips')?.scrollLeft ?? 0;
  show('board', h('main', { class: 'screen board' }, header, tabs, chips, body));
  chips.scrollLeft = chipScroll; // keep the sideways scroll of the chip row across re-renders
}

function standings(b) {
  const ranked = rankEntries(b.entries, state.metric);
  const anyActivity = ranked.some((e) => e.activities > 0);
  if (!anyActivity) {
    return h('section', { class: 'card empty' },
      h('p', null, `No ${SPORT_NOUNS[state.sport]} yet this week.`),
      h('p', { class: 'muted' }, 'First one out the door takes the lead.'));
  }
  const gap = gapLine(ranked, state.metric);
  const top3 = ranked.slice(0, 3);
  const goal = shownTarget(b); // the target line, when it's for this tab and every sport
  const reached = new Set(b.target?.active?.reachedKeys ?? []);
  const scale = Math.max(ranked[0]?.[state.metric] || 0, goal || 0);
  updatePodium(top3.map((e) => e[state.metric]), top3.findIndex((e) => e.isYou), goal);
  const mine = ranked.find((e) => e.isYou);
  const podiumCard = h('section', { class: 'card podium' },
    mine && h('div', { class: 'hero-stat' },
      h('span', { class: 'eyebrow' }, `You \u00b7 ${ordinal(mine.rank)} of ${ranked.length}`
        + (mine.streak > 0 ? ` \u00b7 \u{1F525} ${mine.streak}-week streak` : '')),
      bigNumber(formatMetric(state.metric, mine[state.metric])),
      goal && h('span', { class: 'big-of' }, `of ${formatTarget(state.metric, goal)} target`)),
    podiumHost,
    h('div', { class: 'podium-labels' }, [1, 0, 2].map((i) => {
      const e = top3[i];
      return h('div', { class: `podium-label${e?.isYou ? ' you' : ''}` },
        e && [
          h('span', { class: 'podium-place' }, ['1st', '2nd', '3rd'][i]),
          h('span', { class: 'podium-name' }, e.isYou ? 'You' : e.nickname),
          h('span', { class: 'podium-value' }, formatMetric(state.metric, e[state.metric])),
        ]);
    })));
  return [podiumCard, h('section', { class: 'card standings', 'aria-label': 'Leaderboard' },
    h('ol', { class: 'rows' }, ranked.map((e) => h('li', { class: `row${e.isYou ? ' you' : ''}` },
      h('span', { class: 'rank' }, String(e.rank)),
      h('span', { class: 'avatar', vars: { '--hue': String(hueFromKey(e.key)) }, 'aria-hidden': 'true' }, initials(e.nickname)),
      h('span', { class: 'name' }, e.isYou ? 'You' : e.nickname,
        reached.has(e.key) && h('span', { class: 'hit', title: 'Hit the target' }, '\u2713'),
        e.streak > 0 && h('span', { class: 'streak', title: `Hit the target ${e.streak} weeks in a row` }, `\u{1F525}${e.streak}`)),
      h('span', { class: 'value' }, formatMetric(state.metric, e[state.metric])),
      h('span', {
        class: 'bar',
        vars: {
          '--w': `${(scale > 0 ? (e[state.metric] / scale) * 100 : 0).toFixed(1)}%`,
          ...(goal ? { '--t': `${((goal / scale) * 100).toFixed(1)}%` } : {}),
        },
        'aria-hidden': 'true',
      }, goal && h('span', { class: 'bar-target' }))))),
    gap && h('p', { class: 'gap' }, gap),
    ranked.filter((e) => e.activities > 0).length >= 2 && h('button', {
      class: 'link chart-link', type: 'button', onclick: renderChart,
    }, `${chartView().title} \u2192`))];
}

/** "38.1 km" → big "38.1" and a small lime "KM", like a poster. */
function bigNumber(text) {
  return h('span', { class: 'big-number' }, text.split(/(\d[\d.,]*)/).filter(Boolean).map((part) =>
    /^\d/.test(part) ? h('span', { class: 'big-digits' }, part) : h('span', { class: 'big-unit' }, part.trim())));
}

function ordinal(n) {
  const s = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' })[n % 10] || 'th';
  return `${n}${s}`;
}

// ---------- Last week ----------

const joinNames = (names) => (names.length <= 1 ? names.join('')
  : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** The "Last week" card: on the board from Monday until Wednesday, or until you hide it. */
const recapKey = () => `recap-hidden-${state.me?.room?.id ?? 0}`;

function recapCard(b) {
  const r = b.recap;
  if (!r || (!r.winners.length && !r.you) || store.get(recapKey()) === r.week.start) return null;
  const hide = () => {
    store.set(recapKey(), r.week.start);
    renderBoard();
  };
  const youWon = r.winners.some((w) => w.isYou);
  const names = r.winners.map((w) => (w.isYou ? 'You' : w.nickname));
  const headline = !r.winners.length ? (b.sharing ? 'A quiet week' : 'Your week')
    : youWon && names.length === 1 ? 'You won!'
    : `${joinNames(names)} won`;
  const you = r.you;
  const youLine = you && (you.rank
    ? `You: ${ordinal(you.rank)} of ${r.members} \u00b7 ${formatDistance(you.distance)} \u00b7 ${formatSweat(you.sweat)}`
    : `You: ${formatDistance(you.distance)} \u00b7 ${formatDuration(you.movingTime)} \u00b7 ${formatSweat(you.sweat)}`);
  const targetLine = r.target && [
    r.reached !== null ? `${r.reached} of ${r.members} hit ${formatGoal(r.target)}.` : '',
    you?.hit === true ? 'You did \u2713' : you?.hit === false ? "You didn't this time." : '',
  ].filter(Boolean).join(' ');

  return h('section', { class: 'card recap stack' },
    h('div', { class: 'target-head' },
      h('span', { class: 'eyebrow' }, `Last week \u00b7 ${weekRangeLabel({ ...r.week, timeZone: b.week.timeZone })}`),
      h('button', { class: 'link small', type: 'button', onclick: hide }, 'Hide')),
    h('p', { class: 'recap-headline' }, headline,
      r.winners.length && h('span', { class: 'muted' }, ` with ${formatSweat(r.winners[0].sweat)}`)),
    youLine && h('p', null, youLine),
    targetLine && h('p', { class: 'muted small' }, targetLine),
    b.me.streak > 0 && h('p', { class: 'streak-line' }, `\u{1F525} ${b.me.streak}-week streak`));
}

// ---------- Notifications ----------

const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function keyBytes(b64url) {
  const s = atob(b64url.replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

const sameKey = (a, b) => a && b && a.byteLength === b.byteLength
  && new Uint8Array(a).every((x, i) => x === new Uint8Array(b)[i]);

/** Removes this device's subscription (here and on the server). Never throws. */
async function forgetThisDevice({ server = true } = {}) {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    if (!sub) return;
    if (server) await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
    await sub.unsubscribe();
  } catch { /* not fatal */ }
}

const MOTION_CHOICES = [['system', 'Auto'], ['on', 'On'], ['off', 'Off']];

/** Background motion: follow the iPhone's Reduce Motion setting, or override it for this app. */
function motionCard() {
  const current = () => store.get('motion') || 'on';
  const note = h('p', { class: 'muted small' });
  const paintNote = () => {
    const sys = matchMedia('(prefers-reduced-motion: reduce)').matches;
    note.textContent = current() === 'system'
      ? (sys ? 'Reduce Motion is on for this iPhone, so the background stays still. Choose On to have it move.'
        : 'Auto follows Reduce Motion on this iPhone. The background moves and zooms as you scroll.')
      : current() === 'on' ? 'The background moves and zooms as you scroll, even with Reduce Motion on.'
        : 'The background stays still.';
  };
  const seg = h('div', { class: 'tabs three', role: 'group', 'aria-label': 'Background motion' });
  const paint = () => {
    seg.replaceChildren(...MOTION_CHOICES.map(([value, label]) => h('button', {
      type: 'button',
      class: 'tab',
      'aria-pressed': String(current() === value),
      onclick: async () => {
        store.set('motion', value);
        (await scene3d)?.setMotionPreference(value);
        paint();
      },
    }, label)));
    paintNote();
  };
  paint();
  return h('section', { class: 'card stack' },
    h('h2', { class: 'card-title' }, 'Background motion'),
    seg,
    note);
}

function notificationsCard() {
  const toggle = h('input', { id: 'notify', type: 'checkbox', disabled: true });
  const note = h('p', { class: 'muted small' }, 'Checking\u2026');
  setupNotifications(toggle, note);
  return h('section', { class: 'card stack' },
    h('label', { class: 'check', for: 'notify' }, toggle, h('span', null, 'Notifications on this iPhone')),
    h('p', { class: 'muted small' }, 'When someone passes your Sweat this week, and a recap of last week every Monday morning.'),
    note);
}

async function setupNotifications(toggle, note) {
  const say = (text) => { note.textContent = text; };
  if (!pushSupported()) {
    return say(isIOS && !isStandalone()
      ? 'Open the app from your Home Screen to turn these on (iOS 16.4 or later).'
      : "This browser can't show notifications.");
  }
  let info;
  try {
    info = await api('/api/push');
  } catch (err) {
    if (!err.handled) say("Couldn't check notifications. Try again later.");
    return;
  }
  if (!info.enabled) return say("Notifications aren't set up on the server yet.");
  const reg = await navigator.serviceWorker.ready;
  const key = keyBytes(info.publicKey);
  let sub = await reg.pushManager.getSubscription();
  const status = () => say(Notification.permission === 'denied'
    ? 'Blocked. Turn them on in the iPhone Settings app \u203a Notifications \u203a Leaderboard.'
    : toggle.checked ? 'On.' : 'Off.');
  toggle.checked = Boolean(sub) && Notification.permission === 'granted';
  toggle.disabled = Notification.permission === 'denied';
  status();

  toggle.onchange = async () => {
    const wanted = toggle.checked;
    toggle.disabled = true;
    try {
      if (wanted) {
        // iOS only shows the permission prompt straight from a tap, so ask before anything else.
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          toggle.checked = false;
          return;
        }
        if (sub && !sameKey(sub.options?.applicationServerKey, key)) {
          await sub.unsubscribe(); // made for an older server key
          sub = null;
        }
        sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        await api('/api/push/subscribe', { method: 'POST', body: sub.toJSON() });
        api('/api/push/test', { method: 'POST', body: {} }).catch(() => {});
      } else if (sub) {
        await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } });
        await sub.unsubscribe();
        sub = null;
      }
    } catch (err) {
      if (err.handled) return;
      toggle.checked = !wanted;
      toast(isNetworkError(err) ? "You're offline." : err.message || "Couldn't change notifications.");
    } finally {
      toggle.disabled = Notification.permission === 'denied';
      status();
    }
  };
}

// ---------- Group target ----------

/** The target to draw on the board: on the Sweat tab with every sport, since runs and walks count together. */
function shownTarget(b) {
  return state.metric === 'sweat' && state.sport === 'all' ? b.target?.active?.sweat || null : null;
}

/** "30 Sweat" rather than "30.0 Sweat" for the target itself. */
const formatTarget = (metric, value) => (metric === 'sweat' ? `${value} Sweat` : formatMetric(metric, value));

// Sweat per km at a steady pace on flat ground is 12 ÷ pace (minutes per km).
const SWEAT_PACES = [
  ['Walk', 15], ['Walk', 12], ['Walk', 10],
  ['Run', 8], ['Run', 7], ['Run', 6], ['Run', 5], ['Run', 4],
];

/**
 * The (?) next to "Weekly target" and the panel it opens: how pace turns into Sweat, as a table,
 * with how far you'd still need to go at each pace (or how far the whole target is, once done).
 * Open or closed is kept across board reloads.
 */
function sweatHelp(active, toGo) {
  const panelId = 'sweat-help';
  const open = state.sweatHelpOpen === true;
  const km = (n) => (n < 10 ? (Math.ceil(n * 10) / 10).toFixed(1) : String(Math.ceil(n)));
  const need = toGo > 0 ? toGo : active?.sweat; // what the last column measures
  const button = h('button', {
    class: 'help-button', type: 'button', 'aria-label': 'How Sweat works',
    'aria-expanded': String(open), 'aria-controls': panelId,
    onclick: () => { state.sweatHelpOpen = !open; renderBoard(); },
  }, '?');
  const panel = open && h('div', { class: 'sweat-help', id: panelId },
    h('p', { class: 'small' }, 'Every run and walk scores Sweat for each km, by its pace. Faster scores more, runs and walks alike.'),
    h('table', { class: 'sweat-table' },
      h('thead', null, h('tr', null,
        h('th', { scope: 'col' }, ''),
        h('th', { scope: 'col' }, 'Pace'),
        h('th', { scope: 'col' }, 'Sweat per km'),
        need && h('th', { scope: 'col' }, toGo > 0 ? `km for the ${toGo.toFixed(1)} left` : `km for ${need}`))),
      h('tbody', null, SWEAT_PACES.map(([sport, pace]) => h('tr', null,
        h('th', { scope: 'row' }, sport),
        h('td', null, String(pace)),
        h('td', null, String(+(12 / pace).toFixed(2))),
        need && h('td', null, km(need / (12 / pace))))))),
    h('p', { class: 'muted small' },
      'Pace is minutes per km. Hills add a little: 100 m up over 5 km is +10%. '
      + 'An activity averaging over 25 km/h (a bus or car with the watch on) scores nothing.'));
  return { button, panel };
}

/** About how far, at SWEAT.md's reference paces, makes up this much Sweat: 2 per km run at pace 6, 1 per km walked at pace 12. */
function sweatHint(sweat) {
  const km = (n) => `${n < 10 ? (Math.ceil(n * 10) / 10).toFixed(1) : Math.ceil(n)} km`;
  return `about ${km(sweat / 2)} of running at pace 6, or ${km(sweat)} of walking at pace 12`;
}

function targetCard(b) {
  const { active, pending } = b.target ?? {};
  if (!active && !pending && !b.sharing) return null;

  const you = active?.you ?? { sweat: 0, run: 0, walk: 0 };
  const done = !!active && you.sweat + 1e-6 >= active.sweat; // same test as the server's
  const toGo = active ? Math.ceil((active.sweat - you.sweat) * 10 - 1e-6) / 10 : 0; // rounded up, so it's enough
  const help = sweatHelp(active, done ? 0 : toGo);
  const activeBlock = active
    ? h('div', { class: 'target-active' },
      h('div', { class: 'target-head' },
        h('span', { class: 'eyebrow-with-help' }, h('span', { class: 'eyebrow' }, 'Weekly target'), help.button),
        b.sharing && h('span', { class: 'muted small' }, `${active.reached} of ${active.members} there`)),
      h('p', { class: 'target-value' }, formatGoal(active)),
      h('div', { class: 'goal-part' },
        h('div', { class: 'goal-part-head' },
          h('span', null, 'You'),
          h('span', { class: `muted small${done ? ' goal-done' : ''}` },
            done ? `\u2713 ${formatSweat(you.sweat)}` : `${formatSweat(you.sweat)} of ${formatGoal(active)}`)),
        h('div', { class: 'progress', vars: { '--p': `${(goalProgress(active, you) * 100).toFixed(1)}%` } })),
      h('p', { class: 'muted small' }, `Run ${formatDistance(you.run)} \u00b7 Walk ${formatDistance(you.walk)} this week.`),
      done && h('p', { class: 'muted small' }, 'Done! Target hit this week.'),
      b.me.streak > 0 && h('p', { class: 'streak-line' },
        `\u{1F525} ${b.me.streak}-week streak. ${done ? 'Locked in for this week.' : `Hit it again to make it ${b.me.streak + 1}.`}`),
      help.panel)
    : h('div', { class: 'target-none' },
      h('span', { class: 'eyebrow-with-help' }, h('span', { class: 'eyebrow' }, 'Weekly target'), help.button),
      help.panel,
      h('p', { class: 'muted' }, 'No target yet. Set a weekly Sweat goal, and once more than half agree it shows on the board.'));

  const pendingBlock = pending && h('div', { class: 'target-pending' },
    h('span', { class: 'eyebrow muted-eyebrow' },
      pending.proposedByYou ? 'You proposed' : `${pending.proposedBy} proposed`),
    h('p', { class: 'target-value small-value' },
      formatGoal(pending)),
    h('ul', { class: 'votes' }, pending.votes.map((v) => h('li', { class: `vote${v.vote === 'agree' ? ' agreed' : v.vote === 'decline' ? ' declined' : ''}` },
      h('span', { class: 'avatar small-avatar', vars: { '--hue': String(hueFromKey(v.key)) } }, initials(v.nickname)),
      h('span', null, v.isYou ? 'You' : v.nickname),
      h('span', { class: 'vote-mark', 'aria-label': v.vote === 'agree' ? 'agreed' : v.vote === 'decline' ? 'declined' : 'not voted' },
        v.vote === 'agree' ? '\u2713' : v.vote === 'decline' ? '\u2715' : '\u2026')))),
    h('p', { class: 'muted small' },
      `${pending.agrees} of ${pending.members} agree. It starts at ${pending.needed} (more than half).`
      + (active ? ' The current target stays until then.' : '')),
    h('div', { class: 'row-buttons' },
      pending.yourVote !== 'agree' && h('button', { class: 'button', type: 'button', onclick: () => voteTarget(pending.id, 'agree') },
        pending.yourVote === 'decline' ? 'Agree instead' : 'Agree'),
      pending.yourVote !== 'decline' && !pending.proposedByYou && h('button', { class: 'button secondary', type: 'button', onclick: () => voteTarget(pending.id, 'decline') },
        pending.yourVote === 'agree' ? 'Decline instead' : 'Decline'),
      pending.canWithdraw && h('button', { class: 'button secondary', type: 'button', onclick: () => withdrawTarget(pending.id) }, 'Withdraw')));

  return h('section', { class: 'card target stack' },
    activeBlock,
    pendingBlock,
    b.sharing && !pending && h('button', { class: 'button secondary', type: 'button', onclick: renderTargetEditor },
      active ? 'Change the target' : 'Set a target'),
    b.sharing && pending && h('button', { class: 'link small', type: 'button', onclick: renderTargetEditor }, 'Propose something else'));
}

async function targetAction(path, body, done) {
  try {
    await api(path, { method: 'POST', body });
    if (done) toast(done);
  } catch (err) {
    if (err.handled) return;
    toast(isNetworkError(err) ? "You're offline." : err.message);
  }
  await loadBoard();
}

function voteTarget(id, vote) {
  targetAction('/api/target/vote', { id, vote }, vote === 'agree' ? 'You agreed.' : 'You declined.');
}

function withdrawTarget(id) {
  targetAction('/api/target/withdraw', { id }, 'Proposal withdrawn.');
}

const TARGET_PRESETS = [20, 25, 30, 40];

function renderTargetEditor() {
  const current = state.board?.target?.active;
  const error = h('p', { class: 'error', role: 'alert' });
  const submit = h('button', { class: 'button', type: 'submit' }, 'Propose to the group');
  const hint = h('p', { class: 'muted small' });
  const input = h('input', {
    id: 'target-sweat', type: 'text', inputmode: 'numeric', autocomplete: 'off', enterkeyhint: 'done', placeholder: '25',
    oninput: () => paintHint(),
  });
  if (current) input.value = String(current.sweat);
  const read = () => {
    const raw = input.value.trim().replace(',', '.');
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) && n > 0 ? Math.round(n) : NaN;
  };
  function paintHint() {
    const n = read();
    hint.textContent = Number.isNaN(n) ? '' : `${n} Sweat is ${sweatHint(n)}.`;
  }
  const presets = h('div', { class: 'chips' }, TARGET_PRESETS.map((n) => h('button', {
    type: 'button', class: 'chip', onclick: () => { input.value = String(n); paintHint(); },
  }, `${n}`)));

  async function onSubmit(e) {
    e.preventDefault();
    error.textContent = '';
    const sweat = read();
    if (Number.isNaN(sweat)) { error.textContent = 'Enter a number of Sweat, like 25.'; return; }
    submit.disabled = true;
    try {
      await api('/api/target', { method: 'POST', body: { sweat } });
      toast('Proposed. It starts once more than half agree.');
      renderBoard();
      loadBoard();
    } catch (err) {
      if (err.handled) return;
      error.textContent = isNetworkError(err) ? "You're offline. Try again in a moment." : err.message;
      submit.disabled = false;
    }
  }

  show('target', h('main', { class: 'screen settings' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: () => renderBoard() }, '\u2039'),
      h('h1', null, current ? 'Change target' : 'Set a target'),
      h('span', { class: 'icon-spacer' })),
    h('form', { class: 'card stack', onsubmit: onSubmit },
      h('p', { class: 'muted' }, 'Sweat scores runs and walks on one scale, from distance, pace and climbing. '
        + '1 km walked at pace 12 is 1 Sweat; 1 km run at pace 6 is 2. Faster and hillier scores more.'),
      h('label', { for: 'target-sweat' }, 'Weekly Sweat target'),
      h('div', { class: 'input-with-unit' }, input, h('span', { class: 'input-unit' }, 'Sweat')),
      presets,
      hint,
      error,
      submit,
      h('p', { class: 'muted small' }, current
        ? `It changes once more than half of the people sharing agree. Until then the target stays at ${formatGoal(current)}.`
        : 'It starts once more than half of the people sharing agree.'))));
  paintHint();
  input.focus();
}

function notSharing(b) {
  return h('section', { class: 'card stack' },
    h('p', null, "You're not sharing, so you only see your own totals."),
    totalsGrid(b.me),
    h('button', { class: 'button', type: 'button', onclick: renderSettings }, 'Join the leaderboard'));
}

function totalsGrid(me) {
  return h('dl', { class: 'totals' },
    h('div', null, h('dt', null, 'Sweat'), h('dd', null, formatSweat(me.sweat).replace(' Sweat', ''))),
    h('div', null, h('dt', null, 'Distance'), h('dd', null, formatDistance(me.distance))),
    h('div', null, h('dt', null, 'Time'), h('dd', null, formatDuration(me.movingTime))),
    h('div', null, h('dt', null, 'Activities'), h('dd', null, formatCount(me.activities))));
}

function myActivities(b) {
  return h('section', { class: 'card' },
    h('h2', null, 'Your activities'),
    b.myActivities.length === 0
      ? h('p', { class: 'muted' }, `No ${SPORT_NOUNS[state.sport]} yet this week.`)
      : activityList(b.myActivities, 'mine'),
    b.nextWeekActivities > 0 && h('p', { class: 'muted small' },
      `${b.nextWeekActivities === 1 ? 'One more is' : `${b.nextWeekActivities} more are`} from your Monday, so ${b.nextWeekActivities === 1 ? 'it counts' : 'they count'} next week. That opens ${resetLabel(b.week.closesAt)}.`));
}

const SHORT_LIST = 5; // activities shown before "Show all"
const openLists = new Set(); // lists left open, so a refresh doesn't fold them again

/**
 * A list of activities, newest first: day, title (or the sport when there's none), stats, View on
 * Strava. A long one shows the latest few and a button for the rest. `key` names the list.
 */
function activityList(list, key) {
  const items = list.map(activityItem);
  if (list.length <= SHORT_LIST + 1) return h('ul', { class: 'activities' }, items); // no button just to hide one
  const button = h('button', { class: 'button secondary show-all', type: 'button', onclick: () => {
    if (!openLists.delete(key)) openLists.add(key);
    update();
  } });
  const update = () => {
    const open = openLists.has(key);
    items.forEach((li, i) => { li.hidden = !open && i >= SHORT_LIST; });
    button.textContent = open ? 'Show fewer' : `Show all ${list.length}`;
    button.setAttribute('aria-expanded', String(open));
  };
  update();
  return [h('ul', { class: 'activities' }, items), button];
}

function activityItem(a) {
  return h('li', null,
    h('span', { class: 'day' }, weekdayLabel(a.startDate, 'UTC')), // the clock where it started
    h('span', { class: 'activity' },
      h('span', { class: 'activity-name' }, a.name || a.sportType),
      h('span', { class: 'muted small' },
        // With no title (other people's), the sport is already the heading, so it's left out here.
        [a.name && a.sportType, formatDistance(a.distance), formatDuration(a.movingTime),
          a.elevation >= 1 && `${Math.round(a.elevation)} m up`, a.tooFast ? 'too fast for Sweat' : formatSweat(a.sweat)]
          .filter(Boolean).map((part) => part.replace(/ /g, '\u00a0')).join(' · '))), // each stat stays on one line
    h('a', { class: 'strava-link', href: a.url, target: '_blank', rel: 'noopener' }, 'View on Strava'));
}

// ---------- Distance vs time (scatter) ----------

const SVG_NS = 'http://www.w3.org/2000/svg';

function svg(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v !== null && v !== undefined && v !== false) el.setAttribute(k, v);
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function peopleIcon() {
  return svg('svg', { viewBox: '0 0 24 24', width: '22', height: '22', 'aria-hidden': 'true', class: 'people-icon' },
    svg('circle', { cx: '9', cy: '8', r: '3.5' }),
    svg('path', { d: 'M2.5 19.5c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6' }),
    svg('circle', { cx: '17', cy: '9', r: '2.8' }),
    svg('path', { d: 'M16.5 13.6c3 .1 5 2.2 5 5.4' }));
}

/** Round step for about `count` ticks between 0 and max: 1, 2, 2.5 or 5 times a power of ten. */
function niceStep(max, count = 4) {
  const raw = max / count;
  const pow = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => s >= raw);
}

/** Pace as "5:47 /km". */
function formatPace(seconds, metres) {
  if (!(metres > 0) || !(seconds > 0)) return '';
  const secPerKm = Math.round(seconds / (metres / 1000));
  return `${Math.floor(secPerKm / 60)}:${String(secPerKm % 60).padStart(2, '0')} /km`;
}

/**
 * One dot per person sharing: moving time across, distance up. Your dot is lime, the rest grey,
 * names next to the dots where they fit. Tap or focus a dot for its numbers. The standings list
 * above is the table view of the same data.
 */
function scatterCard(b) {
  const people = b.entries.filter((e) => e.activities > 0);
  if (people.length < 2) return null;

  const W = 300, H = 220;
  const pad = { l: 30, r: 10, t: 14, b: 28 };
  const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;
  const view = chartView();
  // The target is in Sweat, so its line shows on Sweat vs time, with every sport (it counts both).
  const goal = view.metric === 'sweat' && state.sport === 'all' ? b.target?.active?.sweat || null : null;

  const maxH = Math.max(...people.map((e) => e.movingTime / 3600));
  const maxY = Math.max(...people.map(view.value), goal || 0);
  const xStep = niceStep(maxH || 1), yStep = niceStep(maxY || 1);
  const xMax = Math.ceil((maxH * 1.06) / xStep) * xStep || xStep;
  const yMax = Math.ceil((maxY * 1.06) / yStep) * yStep || yStep;
  const x = (hours) => pad.l + (hours / xMax) * pw;
  const y = (v) => pad.t + ph - (v / yMax) * ph;
  const ticks = (max, step) => Array.from({ length: Math.round(max / step) + 1 }, (_, i) => +(i * step).toFixed(6));
  const hourLabel = (v) => (v === 0 ? '0' : v < 1 ? `${Math.round(v * 60)}m` : `${+v.toFixed(2)}h`);

  const grid = svg('g', { class: 'sc-grid' },
    ticks(yMax, yStep).map((v) => [
      svg('line', { x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v), class: v === 0 ? 'sc-axis' : null }),
      svg('text', { x: pad.l - 6, y: y(v), 'text-anchor': 'end', 'dominant-baseline': 'middle' }, String(v)),
    ]),
    ticks(xMax, xStep).map((v) => svg('text', { x: x(v), y: H - pad.b + 16, 'text-anchor': 'middle' }, hourLabel(v))));

  const goalText = goal && `Target ${goal} Sweat`;
  const target = goal && svg('g', { class: 'sc-target' },
    svg('line', { x1: pad.l, x2: W - pad.r, y1: y(goal), y2: y(goal) }),
    svg('text', { x: pad.l + 4, y: y(goal) - 5, 'text-anchor': 'start' }, goalText));

  // Others first so your dot is drawn on top.
  const dots = [...people].sort((a, b2) => a.isYou - b2.isYou).map((e) => ({
    e, cx: x(e.movingTime / 3600), cy: y(view.value(e)), label: e.isYou ? 'You' : e.nickname,
  }));

  // Direct labels: right of the dot, else left, above or below; skipped if every spot collides.
  const boxes = dots.map((d) => ({ x: d.cx - 6, y: d.cy - 6, w: 12, h: 12 }));
  if (goal) boxes.push({ x: pad.l + 4, y: y(goal) - 16, w: goalText.length * 6 + 2, h: 13 });
  const overlaps = (a) => a.x < pad.l || a.x + a.w > W || a.y < 0 || a.y + a.h > pad.t + ph
    || boxes.some((o) => a.x < o.x + o.w && o.x < a.x + a.w && a.y < o.y + o.h && o.y < a.y + a.h);
  const labels = [...dots].sort((a, b2) => b2.e.isYou - a.e.isYou).map((d) => {
    const w = d.label.length * 7 + 2, hgt = 14;
    const spots = [
      { x: d.cx + 9, y: d.cy - hgt / 2, anchor: 'start' },
      { x: d.cx - 9 - w, y: d.cy - hgt / 2, anchor: 'end' },
      { x: d.cx - w / 2, y: d.cy - 9 - hgt, anchor: 'middle' },
      { x: d.cx - w / 2, y: d.cy + 9, anchor: 'middle' },
    ];
    const spot = spots.find((sp) => !overlaps({ x: sp.x, y: sp.y, w, h: hgt }));
    if (!spot) return null;
    boxes.push({ x: spot.x, y: spot.y, w, h: hgt });
    const tx = spot.anchor === 'start' ? spot.x : spot.anchor === 'end' ? spot.x + w : d.cx;
    return svg('text', { x: tx, y: spot.y + hgt / 2, 'text-anchor': spot.anchor, 'dominant-baseline': 'middle',
      class: `sc-label${d.e.isYou ? ' you' : ''}` }, d.label);
  });

  const tip = h('div', { class: 'sc-tip', role: 'status', 'aria-live': 'polite', hidden: true });
  let active = null;
  const select = (d, g) => {
    active?.classList.remove('active');
    if (!d || active === g) { active = null; tip.hidden = true; return; }
    active = g;
    g.classList.add('active');
    tip.replaceChildren(
      h('strong', null, d.label),
      h('span', null, [view.metric === 'sweat' && formatSweat(d.e.sweat), formatDistance(d.e.distance),
        formatDuration(d.e.movingTime), formatPace(d.e.movingTime, d.e.distance)]
        .filter(Boolean).join(' · ')));
    tip.hidden = false;
    // Place the tip over the dot, kept inside the card.
    const wrapW = tip.parentElement.clientWidth, tipW = tip.offsetWidth;
    const centre = (d.cx / W) * wrapW;
    tip.style.left = `${Math.min(Math.max(centre, tipW / 2), wrapW - tipW / 2)}px`;
    tip.style.top = `${(d.cy / H) * 100}%`;
    tip.classList.toggle('below', d.cy < H * 0.35);
  };

  const marks = dots.map((d) => {
    const g = svg('g', {
      class: `sc-dot${d.e.isYou ? ' you' : ''}`,
      tabindex: '0',
      role: 'button',
      'aria-label': `${d.label}: ${view.metric === 'sweat' ? `${formatSweat(d.e.sweat)}, ` : ''}${formatDistance(d.e.distance)}, ${formatDuration(d.e.movingTime)}`,
    },
    svg('circle', { cx: d.cx, cy: d.cy, r: 16, class: 'sc-hit' }),
    svg('circle', { cx: d.cx, cy: d.cy, r: d.e.isYou ? 6 : 5, class: 'sc-mark' }));
    g.addEventListener('click', (ev) => { ev.stopPropagation(); select(d, g); });
    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); select(d, g); }
    });
    return g;
  });

  const chart = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: 'scatter', role: 'group',
    'aria-label': `${view.axis} against moving time, one dot per person` },
    grid, target, labels, marks);
  chart.addEventListener('click', () => select(null));

  return h('section', { class: 'card scatter-card' },
    h('div', { class: 'scatter-wrap' },
      h('span', { class: 'sc-ylabel muted small' }, view.unit),
      chart,
      tip),
    h('div', { class: 'scatter-foot muted small' },
      view.foot));
}

/** What the chart plots up the side: Sweat from the Sweat tab, distance from the others. */
function chartView() {
  return state.metric === 'sweat'
    ? { metric: 'sweat', axis: 'Sweat', unit: 'Sweat', title: 'Sweat vs time', value: (e) => e.sweat,
      foot: 'Moving time across, Sweat up. Higher and further left is more Sweat an hour: faster or hillier. Tap a dot.' }
    : { metric: 'distance', axis: 'Distance', unit: 'km', title: 'Distance vs time', value: (e) => e.distance / 1000,
      foot: 'Moving time across, distance up. Higher and further left is a faster pace. Tap a dot.' };
}

/** The chart on its own screen, with the sport filter (shared with the board). */
function renderChart() {
  const b = state.board;
  const back = () => { renderBoard(); if (!state.board) loadBoard(); };
  const chips = h('nav', { class: 'chips', 'aria-label': 'Sport' },
    SPORTS.map(([value, label]) => h('button', {
      type: 'button',
      class: 'chip',
      'aria-pressed': String(state.sport === value),
      onclick: async () => {
        if (state.sport === value) return;
        state.sport = value;
        store.set('sport', value);
        renderChart();
        await loadBoard();
        if (state.screen === 'chart') renderChart();
      },
    }, label)));
  const card = b?.sharing ? scatterCard(b) : null;
  show('chart', h('main', { class: 'screen settings chart' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: back }, '‹'),
      h('h1', null, chartView().title),
      h('span', { class: 'icon-spacer' })),
    chips,
    card ?? h('section', { class: 'card empty' },
      h('p', null, `Fewer than two people have ${SPORT_NOUNS[state.sport]} this week.`),
      h('p', { class: 'muted' }, 'The chart needs at least two dots.'))));
}

// ---------- Awards ----------

function trophyIcon() {
  return svg('svg', { viewBox: '0 0 24 24', width: '21', height: '21', 'aria-hidden': 'true', class: 'people-icon' },
    svg('path', { d: 'M7.5 4h9v5.5a4.5 4.5 0 0 1-9 0z' }),
    svg('path', { d: 'M7.5 5.5H4.2c0 3 1.2 4.8 3.7 5.2M16.5 5.5h3.3c0 3-1.2 4.8-3.7 5.2' }),
    svg('path', { d: 'M12 14v3.5M8.5 20.5h7M9.8 20.5c0-1.8 1-3 2.2-3s2.2 1.2 2.2 3' }));
}

/** The 3D view, loaded when it's first needed. Null without WebGL: the picture stays. */
async function getAwardStudio() {
  try {
    awardStudio ??= (await import('./awards.js')).createAwardStudio();
    return awardStudio;
  } catch {
    return null;
  }
}

const awardName = (award, earned) => (earned || !award.hint ? award.name : '???');
const awardDate = (iso, opts = { day: 'numeric', month: 'short', year: 'numeric' }) => new Date(iso).toLocaleDateString(undefined, opts);
/** Image files made from the 3D models (npm run awards). */
const awardPicture = (award, earned) => `/awards/${earned ? '' : 'locked-'}${award.id}.webp`;
const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

async function renderAwards() {
  const body = h('div', { class: 'card center' }, h('div', { class: 'spinner', role: 'status', 'aria-label': 'Loading' }));
  const back = () => { renderBoard(); if (!state.board) loadBoard(); };
  show('awards', h('main', { class: 'screen settings awards' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: back }, '‹'),
      h('h1', null, 'Awards'),
      h('span', { class: 'icon-spacer' })),
    body));

  let data;
  try {
    data = await api('/api/awards');
  } catch (err) {
    if (err.handled || !body.isConnected) return;
    body.replaceWith(h('p', { class: 'error card' }, isNetworkError(err) ? "You're offline." : err.message));
    return;
  }
  if (!body.isConnected) return;

  const mine = new Map(data.awards.map((a) => [a.id, a]));
  const tiles = AWARDS.map((award) => {
    const got = mine.get(award.id) ?? { earnedAt: null, isNew: false, friends: [] };
    const earned = !!got.earnedAt;
    const name = awardName(award, earned);
    return {
      award, earned,
      node: h('button', {
        class: `award-tile${earned ? ' earned' : ''}`, type: 'button', onclick: () => renderAward(award, got),
        'aria-label': `${name}, ${earned ? `earned${got.isNew ? ', new' : ''}` : 'locked'}`,
      }, h('span', { class: 'award-picture' }, h('img', { src: awardPicture(award, earned), alt: '', width: '320', height: '320' })),
      h('span', { class: 'award-name' }, name), got.isNew && h('span', { class: 'badge new-badge' }, 'New')),
    };
  });
  const count = tiles.filter((t) => t.earned).length;
  body.replaceWith(
    h('p', { class: 'muted awards-count' }, count ? `${count} of ${AWARDS.length} earned` : `None of ${AWARDS.length} yet. Tap one to see how to get it.`),
    ...TIERS.map(([tier, label]) => {
      const list = tiles.filter((t) => t.award.tier === tier);
      return h('section', { class: 'award-section' },
        h('h2', null, label, h('span', { class: 'muted' }, `${list.filter((t) => t.earned).length} of ${list.length}`)),
        h('div', { class: 'award-grid' }, list.map((t) => t.node)));
    }));

  // They've been seen now: clear the number. If this fails it just stays until next time.
  const fresh = data.awards.filter((a) => a.isNew).map((a) => a.id);
  if (fresh.length) {
    api('/api/awards/seen', { method: 'POST', body: { ids: fresh } })
      .then(({ newAwards }) => { if (state.board) state.board.newAwards = newAwards; })
      .catch(() => {});
  }
}

/** One award, live in 3D, with how to get it and (once earned) Share. */
async function renderAward(award, got) {
  const earned = !!got.earnedAt;
  const name = awardName(award, earned);
  const host = h('div', { class: 'award-stage' }, h('img', { src: awardPicture(award, earned), alt: '' })); // until the 3D is ready
  const saveButton = earned && h('button', { class: 'button', type: 'button', disabled: true }, usesShareSheet() ? 'Save or share' : 'Save picture');
  const copyButton = earned && canCopyImages() && h('button', { class: 'button secondary', type: 'button', disabled: true }, 'Copy image');
  const friends = got.friends.length > 4 ? [...got.friends.slice(0, 3), `${got.friends.length - 3} more`] : got.friends;
  show('award', h('main', { class: 'screen settings award' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: renderAwards }, '‹'),
      h('span', null),
      h('span', { class: 'icon-spacer' })),
    host,
    h('section', { class: 'card stack award-text' },
      h('h1', null, name),
      h('p', { class: 'muted' }, earned || !award.hint ? award.how : award.hint),
      earned ? h('p', { class: 'award-earned' }, `Earned ${awardDate(got.earnedAt)}`) : h('p', { class: 'muted' }, 'Not earned yet'),
      friends.length > 0 && h('p', { class: 'muted small' }, `${joinNames(friends)} ${got.friends.length === 1 ? 'has' : 'have'} it${earned ? ' too' : ''}.`),
      saveButton,
      copyButton)));

  if (earned) {
    // Made before the tap: phones only open the share sheet straight from one.
    shareCard(award, got).then((card) => {
      saveButton.disabled = false;
      saveButton.addEventListener('click', () => savePicture(card));
      if (!copyButton) return;
      copyButton.disabled = false;
      copyButton.addEventListener('click', () => copyPicture(card));
    }).catch(() => {
      saveButton.textContent = "Couldn't make the picture";
      if (copyButton) copyButton.remove();
    });
  }
  const studio = await getAwardStudio();
  if (!studio || !host.isConnected) return;
  try {
    leaveScreen = studio.mount(host, award, { earned });
  } catch { /* the picture stays */ }
}

/** Has anything been drawn over the card's background where the figure goes? */
function figureDrawn(c, background) {
  const { data } = c.getImageData(240, 250, 600, 600);
  let drawn = 0;
  for (let i = 0; i < data.length; i += 4 * 97) { // a sample is enough
    if (Math.abs(data[i] - background[0]) + Math.abs(data[i + 1] - background[1]) + Math.abs(data[i + 2] - background[2]) > 24) drawn++;
  }
  return drawn > 300;
}

/** The picture you share: the award, your name and the date, on a plain card. */
async function shareCard(award, got) {
  const [w, hgt] = [1080, 1350];
  const canvas = h('canvas', { width: w, height: hgt });
  const c = canvas.getContext('2d', { willReadFrequently: true });
  const font = (size, weight = 700) => `${weight} ${size}px -apple-system, "SF Pro Display", system-ui, sans-serif`;
  const fit = (text, size, max, weight) => {
    let s = size;
    do c.font = font(s, weight); while (c.measureText(text).width > max && (s -= 2) > 20);
  };
  c.fillStyle = '#e9e3d5';
  c.fillRect(0, 0, w, hgt);
  const img = await new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('No picture'));
    el.src = awardPicture(award, true);
  });
  // iPhones can say an image is ready and still draw nothing at first, so look, and try again.
  for (let tries = 0; ; tries++) {
    c.drawImage(img, 40, 30, 1000, 1000);
    if (figureDrawn(c, [0xe9, 0xe3, 0xd5])) break;
    if (tries === 20) throw new Error('The picture stayed empty');
    await wait(100);
  }
  c.fillStyle = '#1b1b1e';
  fit(award.name, 100, w - 160, 800);
  c.fillText(award.name, 80, 1110);
  c.fillStyle = '#55504a';
  fit(award.how, 42, w - 160, 500);
  c.fillText(award.how, 80, 1175);
  c.fillStyle = '#1b1b1e';
  c.font = font(40);
  c.fillText(state.me?.nickname ?? '', 80, 1285);
  c.textAlign = 'right';
  c.fillText(awardDate(got.earnedAt), w - 80, 1285);
  const blob = await new Promise((r) => { canvas.toBlob(r, 'image/png'); });
  return { file: new File([blob], `${award.id}.png`, { type: 'image/png' }), url: canvas.toDataURL('image/png') };
}

/**
 * Phones: the share sheet, which is the only way a web app can reach Photos ("Save Image").
 * Computers save the file: their share menus often have no way to.
 */
function usesShareSheet() {
  const probe = new File([''], 'award.png', { type: 'image/png' });
  return matchMedia('(pointer: coarse)').matches && !!navigator.canShare?.({ files: [probe] });
}

const canCopyImages = () => !!navigator.clipboard?.write && typeof ClipboardItem !== 'undefined';

async function savePicture({ file, url }) {
  if (!usesShareSheet()) {
    h('a', { href: url, download: file.name }).click();
    toast('Saved to your downloads.');
    return;
  }
  try {
    await navigator.share({ files: [file] });
  } catch (err) {
    if (err.name !== 'AbortError') toast("Couldn't open sharing."); // AbortError: they closed it
  }
}

async function copyPicture({ file }) {
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': file })]);
    toast('Copied. Paste it in a chat.');
  } catch {
    toast("Couldn't copy it. Save it instead.");
  }
}

// ---------- Winners (weekly history) ----------

function calendarIcon() {
  return svg('svg', { viewBox: '0 0 24 24', width: '21', height: '21', 'aria-hidden': 'true', class: 'people-icon' },
    svg('rect', { x: '3.5', y: '5', width: '17', height: '15.5', rx: '3' }),
    svg('path', { d: 'M3.5 10h17M8 3v4M16 3v4' }),
    svg('path', { d: 'M9.5 15.2l1.8 1.8 3.4-3.6' }));
}

const monthLabel = (iso, timeZone) => new Date(iso).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone });

function winnerChip(p) {
  return h('span', { class: `winner-chip${p.isYou ? ' you' : ''}` },
    h('span', { class: 'avatar', vars: { '--hue': String(hueFromKey(p.key)) }, 'aria-hidden': 'true' }, initials(p.nickname)),
    p.isYou ? 'You' : p.nickname);
}

async function renderHistory() {
  const body = h('div', { class: 'card center' }, h('div', { class: 'spinner', role: 'status', 'aria-label': 'Loading' }));
  const back = () => { renderBoard(); if (!state.board) loadBoard(); };
  show('history', h('main', { class: 'screen settings history' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: back }, '‹'),
      h('h1', null, 'Winners'),
      h('span', { class: 'icon-spacer' })),
    body));

  let data;
  try {
    data = await api('/api/history');
  } catch (err) {
    if (err.handled || state.screen !== 'history') return;
    body.replaceWith(h('p', { class: 'error card' }, isNetworkError(err) ? "You're offline." : err.message));
    return;
  }
  if (state.screen !== 'history') return;

  if (!data.sharing) {
    body.replaceWith(h('section', { class: 'card stack' },
      h('p', null, "Turn on sharing to see who won each week."),
      h('button', { class: 'button', type: 'button', onclick: renderSettings }, 'Join the leaderboard')));
    return;
  }

  const timeZone = state.board?.week.timeZone;
  const parts = [];

  // Who has won the most.
  const top = data.tally.filter((t) => t.rank === 1 && t.wins > 0);
  if (top.length) {
    const lead = top[0];
    parts.push(h('section', { class: 'card stack most-wins' },
      h('span', { class: 'eyebrow' }, 'Most wins'),
      h('div', { class: 'most-wins-who' },
        top.map((t) => winnerChip(t)),
        h('span', { class: 'most-wins-count' }, `\u{1F3C6} ${lead.wins}`)),
      h('p', { class: 'muted small' }, `${data.weeks.length} ${data.weeks.length === 1 ? 'week' : 'weeks'} so far.`
        + (top.length > 1 ? ' Tied at the top.' : '')),
      h('ol', { class: 'season-rows' }, data.tally.map((t) => h('li', { class: `season-row${t.isYou ? ' you' : ''}` },
        h('span', { class: 'rank' }, String(t.rank)),
        h('span', { class: 'avatar', vars: { '--hue': String(hueFromKey(t.key)) }, 'aria-hidden': 'true' }, initials(t.nickname)),
        h('span', { class: 'name' }, t.isYou ? 'You' : t.nickname),
        h('span', { class: `season-stat${t.wins === lead.wins ? ' lead' : ''}${t.wins === 0 ? ' zero' : ''}`,
          'aria-label': `${t.wins} ${t.wins === 1 ? 'win' : 'wins'}` }, `\u{1F3C6} ${t.wins}`),
        h('span', { class: `season-stat hits${t.hits === 0 ? ' zero' : ''}`, 'aria-label': `${t.hits} weeks on target` }, `✓ ${t.hits}`)))),
      h('p', { class: 'muted small' }, 'A win is the most Sweat in a week. ✓ counts weeks on target.')));
  }

  // This week, still going: whoever is ahead right now.
  const b = state.board;
  const live = b?.sharing && state.sport === 'all' ? rankEntries(b.entries, 'sweat') : null;
  const leaders = live?.[0]?.sweat > 0 ? live.filter((e) => e.rank === 1) : [];

  // Weeks, newest first, grouped by month (of the week's Monday).
  const groups = [];
  for (const w of data.weeks) {
    const label = monthLabel(w.start, timeZone);
    if (groups.at(-1)?.label !== label) groups.push({ label, weeks: [] });
    groups.at(-1).weeks.push(w);
  }

  parts.push(h('section', { class: 'card calendar' },
    leaders.length > 0 && h('div', { class: 'week-row live' },
      h('span', { class: 'week-dates' }, h('strong', null, 'This week'), h('span', { class: 'muted small' }, 'Leading so far')),
      h('span', { class: 'week-winners' }, leaders.map((e) => winnerChip(e)))),
    groups.map((g) => [
      h('h3', { class: 'month' }, g.label),
      g.weeks.map((w) => h('div', { class: `week-row${w.you?.won ? ' won' : ''}` },
        h('span', { class: 'week-dates' },
          h('strong', null, weekRangeLabel({ ...w, timeZone })),
          w.reached !== null && h('span', { class: 'muted small' }, `${w.reached} of ${w.members} hit the target`
            + (w.you?.hit ? ' · you did' : ''))),
        h('span', { class: 'week-winners' },
          w.winners.length ? w.winners.map((p) => winnerChip(p))
            : h('span', { class: 'muted small' }, w.hadWinner ? 'Not sharing now' : 'Nobody moved')))),
    ]),
    !data.weeks.length && h('p', { class: 'muted' },
      "Winners show up here from the first Monday after you joined. Every week's winner is saved when the week closes.")));

  body.replaceWith(...parts);
}

// ---------- People in the group ----------

async function renderMembers() {
  const list = h('div', { class: 'card center' }, h('div', { class: 'spinner', role: 'status', 'aria-label': 'Loading' }));
  const back = () => { renderBoard(); if (!state.board) loadBoard(); };
  show('members', h('main', { class: 'screen settings members' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: back }, '‹'),
      h('h1', null, 'People'),
      h('span', { class: 'icon-spacer' })),
    list));

  let data;
  try {
    data = await api('/api/members');
  } catch (err) {
    if (err.handled || state.screen !== 'members') return;
    list.replaceWith(h('p', { class: 'error card' }, isNetworkError(err) ? "You're offline." : err.message));
    return;
  }
  if (state.screen !== 'members') return;

  const sharing = data.members.filter((m) => m.sharing).length;
  const joined = (iso) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
  const copyCode = async (btn) => {
    try {
      await navigator.clipboard.writeText(data.inviteCode);
      btn.textContent = 'Copied';
    } catch {
      btn.textContent = 'Select it above';
    }
    setTimeout(() => { btn.textContent = 'Copy'; }, 1800);
  };
  const shareInvite = () => navigator.share?.({
    title: 'Weekly Leaderboard',
    text: `Join ${data.room?.name ?? 'our room'} on the weekly leaderboard. Add it to your Home Screen, open it from there, and use the room code ${data.inviteCode}.`,
    url: location.origin,
  }).catch(() => {});
  list.replaceWith(
    data.room ? roomNameCard(data) : '',
    data.inviteCode && h('section', { class: 'card stack room-code' },
      h('span', { class: 'eyebrow' }, 'Room code'),
      h('div', { class: 'room-code-row' },
        h('code', { class: 'room-code-value' }, data.inviteCode),
        h('button', { class: 'button secondary small-button', type: 'button', onclick: (e) => copyCode(e.currentTarget) }, 'Copy')),
      h('p', { class: 'muted small' }, 'Friends use this to join: when they first sign in, or from Rooms if they already use the app. Only share it with people you want in this room.'),
      'share' in navigator && h('button', { class: 'button', type: 'button', onclick: shareInvite }, 'Invite a friend')),
    h('section', { class: 'card' },
      h('p', { class: 'muted small members-count' },
        `${data.members.length} ${data.members.length === 1 ? 'person' : 'people'} · ${sharing} sharing`),
      h('ul', { class: 'members-list' }, data.members.map((m) => {
        const parts = [
          h('span', { class: 'avatar', vars: { '--hue': String(hueFromKey(m.key)) }, 'aria-hidden': 'true' }, initials(m.nickname)),
          h('span', { class: 'member-text' },
            h('span', { class: 'member-name' }, m.isYou ? `${m.nickname} (you)` : m.nickname,
              m.streak > 0 && h('span', { class: 'streak', title: `Hit the target ${m.streak} weeks in a row` }, `\u{1F525}${m.streak}`)),
            h('span', { class: 'muted small' }, `Joined ${joined(m.joinedAt)}`)),
          h('span', { class: `member-badge${m.sharing ? ' on' : ''}` }, m.sharing ? 'Sharing' : 'Not sharing'),
        ];
        // Open someone's activities when you both share yours. Your own row opens yours.
        const openable = m.sharesActivities && (m.isYou || data.sharingActivities);
        return h('li', null, openable
          ? h('button', {
            class: `member member-button${m.isYou ? ' you' : ''}`, type: 'button',
            'aria-label': `${m.isYou ? 'Your' : `${m.nickname}'s`} activities this week`,
            onclick: () => renderPerson(m),
          }, parts, h('span', { class: 'member-chevron', 'aria-hidden': 'true' }, '\u203a'))
          : h('div', { class: `member${m.isYou ? ' you' : ''}` }, parts));
      }))),
    (!data.sharingActivities && data.members.some((m) => !m.isYou && m.sharesActivities)) ? h('p', { class: 'muted small members-note' },
      `${data.members.filter((m) => !m.isYou && m.sharesActivities).length} of them share their activities. `
      + 'Turn on \u201cShow my activities to the group\u201d in Settings to see them.') : '', // replaceWith would print false
    h('p', { class: 'muted small members-note' },
      "Everyone here can see this list of names. Only people who share appear on the leaderboard, and they only see each other's weekly totals. "
      + 'Tap a name with \u203a to see their runs and walks this week. That works only between people who both turned on \u201cShow my activities\u201d.'
      + (data.sharing ? '' : " You're not sharing, so you don't see anyone's totals.")));
}

/** The room's name on the People screen, with Rename: anyone in the room can change it. */
function roomNameCard(data) {
  const card = h('section', { class: 'card stack room-name-card' });
  const by = data.renamedBy && `Renamed by ${data.renamedBy.isYou ? 'you' : data.renamedBy.nickname} on `
    + new Date(data.renamedBy.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

  function showName() {
    card.replaceChildren(
      h('span', { class: 'eyebrow' }, 'Room name'),
      h('div', { class: 'room-code-row' },
        h('h2', { class: 'room-name' }, data.room.name),
        h('button', { class: 'button secondary small-button', type: 'button', onclick: showForm }, 'Rename')),
      by ? h('p', { class: 'muted small' }, by) : '');
  }

  function showForm() {
    const input = h('input', {
      id: 'room-name', type: 'text', maxlength: '40', required: true, value: data.room.name,
      autocomplete: 'off', enterkeyhint: 'done',
    });
    const error = h('p', { class: 'error', role: 'alert' });
    const save = h('button', { class: 'button small-button', type: 'submit' }, 'Save');
    async function onSubmit(e) {
      e.preventDefault();
      save.disabled = true;
      error.textContent = '';
      try {
        state.me = await api('/api/rooms/rename', { method: 'POST', body: { name: input.value } });
        state.board = null;
        toast('Room renamed.');
        renderMembers();
      } catch (err) {
        if (err.handled) return;
        error.textContent = isNetworkError(err) ? "You're offline. Try again in a moment." : err.message;
        save.disabled = false;
      }
    }
    card.replaceChildren(h('form', { class: 'stack', onsubmit: onSubmit },
      h('label', { for: 'room-name' }, 'Room name'),
      input,
      h('p', { class: 'muted small' }, 'Everyone in this room sees the new name. Anyone here can change it.'),
      error,
      h('div', { class: 'button-row' },
        h('button', { class: 'button secondary small-button', type: 'button', onclick: showName }, 'Cancel'),
        save)));
    input.focus();
    input.select();
  }

  showName();
  return card;
}

/** One person's runs and walks this week, from the People screen. Stats only, no titles. */
async function renderPerson(m) {
  const back = () => renderMembers();
  const body = h('div', { class: 'card center' }, h('div', { class: 'spinner', role: 'status', 'aria-label': 'Loading' }));
  show('person', h('main', { class: 'screen settings' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: back }, '\u2039'),
      h('h1', null, m.isYou ? 'You' : m.nickname),
      h('span', { class: 'icon-spacer' })),
    body));

  let data;
  try {
    data = await api(`/api/members/${encodeURIComponent(m.key)}/activities`);
  } catch (err) {
    if (err.handled || state.screen !== 'person') return;
    body.replaceWith(h('p', { class: 'error card' }, isNetworkError(err) ? "You're offline." : err.message));
    return;
  }
  if (state.screen !== 'person') return;
  body.replaceWith(
    h('section', { class: 'card stack' },
      h('span', { class: 'eyebrow' }, `This week \u00b7 ${weekRangeLabel(data.week)}`),
      totalsGrid(data.totals)),
    h('section', { class: 'card' },
      h('h2', null, data.isYou ? 'Your activities' : `${data.nickname}'s activities`),
      data.activities.length === 0
        ? h('p', { class: 'muted' }, 'No runs or walks yet this week.')
        : activityList(data.activities, m.key)),
    h('p', { class: 'muted small members-note' }, data.isYou
      ? 'This is what people who share their activities see of yours. Titles stay private.'
      : `${data.nickname} chose to share these. Titles stay private.`));
}

function footer(b) {
  return h('footer', { class: 'footer' },
    h('p', { class: 'muted small' }, `Resets ${resetLabel(b.week.closesAt)} · Updated ${timeAgo(b.lastSyncAt)}`),
    h('img', { class: 'powered', src: '/brand/api_logo_pwrdBy_strava_horiz_white.svg', alt: 'Powered by Strava', width: '183', height: '19' }));
}

// ---------- Rooms ----------

/** Your rooms: switch between them, join another with its code, or leave one. */
function renderRooms() {
  const me = state.me;
  const rooms = me?.rooms ?? [];
  const back = me?.room ? () => { renderBoard(); if (!state.board) loadBoard(); } : null;

  const input = h('input', {
    id: 'room-code', type: 'text', autocomplete: 'off', autocapitalize: 'none', autocorrect: 'off',
    spellcheck: 'false', enterkeyhint: 'go', required: true, placeholder: 'k7mqtz',
  });
  const error = h('p', { class: 'error', role: 'alert' });
  const joinButton = h('button', { class: 'button', type: 'submit' }, 'Join');

  async function roomCall(path, body, onError) {
    try {
      enterRoom(await api(path, { method: 'POST', body }));
      return true;
    } catch (err) {
      if (err.handled) return false;
      onError(isNetworkError(err) ? "You're offline. Try again in a moment." : err.message);
      return false;
    }
  }

  async function onJoin(e) {
    e.preventDefault();
    joinButton.disabled = true;
    error.textContent = '';
    // Joining a room you're already in just switches to it.
    if (!await roomCall('/api/rooms/join', { code: input.value.trim() }, (m) => { error.textContent = m; })) joinButton.disabled = false;
  }

  async function leave() {
    const ok = confirm(`Leave ${me.room.name}?\n\n`
      + "You'll disappear from its board, People and Winners, and your votes there are removed. "
      + 'You can join again later with its room code.');
    if (ok) await roomCall('/api/rooms/leave', { id: me.room.id }, toast);
  }

  const list = rooms.length > 0 && h('section', { class: 'card' },
    h('p', { class: 'muted small members-count' }, rooms.length === 1 ? 'Your room' : `Your ${rooms.length} rooms`),
    h('ul', { class: 'members-list' }, rooms.map((r) => h('li', null, h('button', {
      class: `member member-button room-row${r.current ? ' you' : ''}`,
      type: 'button',
      'aria-current': r.current ? 'true' : undefined,
      onclick: () => (r.current ? back?.() : roomCall('/api/rooms/select', { id: r.id }, toast)),
    },
    h('span', { class: 'avatar', vars: { '--hue': String(hueFromKey(`${r.id}:${r.name}`)) }, 'aria-hidden': 'true' }, initials(r.name)),
    h('span', { class: 'member-text' },
      h('span', { class: 'member-name' }, r.name),
      h('span', { class: 'muted small' }, r.current ? 'Open now' : 'Tap to switch')),
    r.current ? h('span', { class: 'member-badge on' }, '\u2713') : h('span', { class: 'member-chevron', 'aria-hidden': 'true' }, '\u203a'))))));

  show('rooms', h('main', { class: 'screen settings rooms' },
    h('header', { class: 'board-header' },
      back ? h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: back }, '\u2039') : h('span', { class: 'icon-spacer' }),
      h('h1', null, 'Rooms'),
      h('span', { class: 'icon-spacer' })),
    list || '',
    !me?.room ? h('p', { class: 'card muted' }, "You're not in a room right now. Ask a friend for their room code to join one.") : '',
    h('form', { class: 'card stack', onsubmit: onJoin },
      h('label', { for: 'room-code' }, rooms.length ? 'Join another room' : 'Join a room'),
      input,
      h('p', { class: 'muted small' }, 'Ask someone in that room for its code (People screen). Each room has its own board, target and winners. You pick your name and what you share in each one.'),
      error,
      joinButton),
    rooms.length > 1 && me?.room ? h('section', { class: 'card stack' },
      h('button', { class: 'button danger', type: 'button', onclick: leave }, `Leave ${me.room.name}`),
      h('p', { class: 'muted small' }, 'Your other rooms stay as they are.')) : ''));
}

// ---------- 5. Settings ----------

function renderSettings() {
  const name = h('input', {
    id: 'nickname', type: 'text', maxlength: '24', required: true, autocomplete: 'nickname',
    value: state.me?.nickname || '',
  });
  const share = h('input', { id: 'share', type: 'checkbox', checked: state.me?.shareOptIn === true });
  const shareActs = h('input', { id: 'share-activities', type: 'checkbox', checked: state.me?.shareActivities === true });
  // Activities are shared only on top of totals: the second switch needs the first.
  const paintShareActs = () => { shareActs.disabled = !share.checked; };
  share.addEventListener('change', paintShareActs);
  paintShareActs();
  const error = h('p', { class: 'error', role: 'alert' });
  const save = h('button', { class: 'button', type: 'submit' }, 'Save');

  const backToBoard = () => { renderBoard(); if (!state.board) loadBoard(); };

  async function onSubmit(e) {
    e.preventDefault();
    save.disabled = true;
    error.textContent = '';
    try {
      state.me = await api('/api/me', {
        method: 'POST', body: { nickname: name.value, shareOptIn: share.checked, shareActivities: shareActs.checked },
      });
      state.board = null;
      renderBoard();
      loadBoard();
    } catch (err) {
      if (err.handled) return;
      error.textContent = isNetworkError(err) ? "You're offline. Try again in a moment." : err.message;
      save.disabled = false;
    }
  }

  async function signOut() {
    try {
      await forgetThisDevice(); // the next person on this phone shouldn't get your notifications
      await api('/api/logout', { method: 'POST', body: {} });
    } catch (err) {
      if (err.handled) return;
      return toast(isNetworkError(err) ? "You're offline." : err.message);
    }
    state.me = null;
    state.board = null;
    renderJoin();
  }

  async function disconnect() {
    const ok = confirm('Disconnect Strava and delete your data?\n\n'
      + "This removes the app's access to your Strava account and deletes your name, settings and this week's activities from the leaderboard. It can't be undone.");
    if (!ok) return;
    try {
      await api('/api/disconnect', { method: 'POST', body: {} });
    } catch (err) {
      if (err.handled) return;
      return toast(isNetworkError(err) ? "You're offline." : err.message);
    }
    await forgetThisDevice({ server: false }); // the server already deleted it
    state.me = null;
    state.board = null;
    renderJoin("You're disconnected, and your data has been deleted.");
  }

  show('settings', h('main', { class: 'screen settings' },
    h('header', { class: 'board-header' },
      h('button', { class: 'icon-button', type: 'button', 'aria-label': 'Back', onclick: backToBoard }, '‹'),
      h('h1', null, 'Settings'),
      h('span', { class: 'icon-spacer' })),
    h('form', { class: 'card stack', onsubmit: onSubmit },
      state.me?.room && h('span', { class: 'eyebrow' }, (state.me.rooms?.length ?? 0) > 1 ? `In ${state.me.room.name}` : state.me.room.name),
      h('label', { for: 'nickname' }, 'Name on the leaderboard'),
      name,
      shareControl(share),
      h('div', { class: 'share' },
        h('label', { class: 'check', for: shareActs.id }, shareActs, h('span', null, 'Show my activities to the group')),
        h('p', { class: 'muted small' },
          'Each run and walk this week: day, sport, distance, time, climb and Sweat, never titles. '
          + 'Only people who turn this on too can see them, from the People screen. Needs weekly totals on.')),
      (state.me?.rooms?.length ?? 0) > 1 && h('p', { class: 'muted small' }, 'These choices are for this room only. Each of your rooms has its own.'),
      error,
      save),
    notificationsCard(),
    motionCard(),
    h('section', { class: 'card stack' },
      h('button', { class: 'button secondary', type: 'button', onclick: signOut }, 'Sign out'),
      h('p', { class: 'muted small' }, 'Signs out on this device only. Your Strava connection and data stay.'),
      h('button', { class: 'button danger', type: 'button', onclick: disconnect }, 'Disconnect Strava and delete my data')),
    h('section', { class: 'card privacy' },
      h('h2', null, 'Privacy'),
      h('p', null, h('strong', null, 'What this app keeps: '),
        "your Strava sign-in tokens, the name you chose, and this week's runs and walks (sport, start time, distance, moving time, elevation gain, title, which country and local time, and whether Strava lists it as a group activity). For The Traveller award it also remembers which countries you got 20 Sweat in, until you earn it. It doesn't keep rides or other sports, maps, routes, GPS locations, heart rate or photos, and it skips “Only You” activities."),
      h('p', null, h('strong', null, 'Who sees what: '),
        'everyone in the group can see your name and whether you share (on the People screen). If you share, the group sees your weekly totals, your streak and the awards they earned you. Your individual activities stay private, unless you also turn on “Show my activities to the group”: then people who turned it on too can see each run and walk (day, sport, distance, time, climb and Sweat, never titles), and the awards you got for single activities. Awards belong to your account, so one you won in another room shows too.'),
      h('p', null, h('strong', null, 'How long: '),
        "activities are deleted when the week ends. Last week's totals stay 2 more days for the Monday recap. The time zone of your latest run or walk is kept, to know when everyone's week is over. Your streak is kept as a single number, and whether you won each week and hit the target, as yes/no flags. Awards are kept as a name and a date, never the activity. Disconnecting deletes everything straight away."),
      h('p', null, h('strong', null, 'Where: '),
        "on Cloudflare (Workers and D1), which hosts the app. Cloudflare's own backups of the database expire after 7 days.")),
    h('footer', { class: 'footer' },
      h('img', { class: 'powered', src: '/brand/api_logo_pwrdBy_strava_horiz_white.svg', alt: 'Powered by Strava', width: '183', height: '19' }))));
}

// ---------- Error or offline ----------

function renderError(err) {
  const offline = isNetworkError(err);
  show('error', h('main', { class: 'screen center' },
    h('div', { class: 'card stack center-text' },
      h('h2', null, offline ? "You're offline" : 'Something went wrong'),
      h('p', { class: 'muted' }, offline
        ? 'Connect to the internet, then try again.'
        : err?.message || 'The server had a problem. Try again in a moment.'),
      h('button', { class: 'button', type: 'button', onclick: boot }, 'Retry'))));
}

// ---------- Start ----------

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (state.screen === 'board' && Date.now() - state.boardLoadedAt > STALE_MS) loadBoard();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => { /* not fatal */ });
  // Tapping a notification while the app is open: show the latest board.
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data?.type === 'refresh' && state.screen === 'board') loadBoard();
  });
}

boot();
