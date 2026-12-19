# 3. Home Screen web app

The frontend is a small website served by your backend from `public/`. Friends open it in Safari once, add it to the Home Screen, and from then on it opens full screen with its own icon, like any other app.

## Files

| File | Purpose |
|------|---------|
| `index.html` | One page: meta tags, manifest link, an empty `<div id="app">`, and the script |
| `app.js` | All screens and logic (ES module, no framework, no build step) |
| `styles.css` | Styles, dark theme, iPhone safe areas |
| `manifest.webmanifest` | Name, icons, colours, `display: standalone` |
| `sw.js` | Service worker: caches the app shell so it opens quickly and works offline |
| `icons/` | `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, `apple-touch-icon.png` (180 × 180) |
| `brand/` | The official "Connect with Strava" button and "Powered by Strava" logo, unmodified |

## Screens and how the app moves between them

```mermaid
stateDiagram-v2
    state "Checking session" as Boot
    state "Join" as Join
    state "Connecting" as Connecting
    state "Choose name and sharing" as Onboard
    state "Leaderboard" as Board
    state "Settings" as Settings
    state "Error or offline" as Err

    [*] --> Boot
    Boot --> Join : GET /api/me is 401, no sign-in in progress
    Boot --> Connecting : 401, but a sign-in started in the last 15 min
    Boot --> Onboard : signed in, onboarded false
    Boot --> Board : signed in, onboarded true
    Boot --> Err : network error

    Join --> Connecting : POST /auth/start ok, open Strava
    Connecting --> Boot : /auth/status says done
    Connecting --> Join : expired, or Start again tapped

    Onboard --> Board : POST /api/me saved

    Board --> Board : change metric or sport, Refresh
    Board --> Settings : gear button
    Board --> Join : any call returns 401

    Settings --> Board : Save or Back
    Settings --> Join : Sign out, or Disconnect

    Err --> Boot : Retry
```

### 1. Join

- App name and a one-line description
- **Install hint** if the app is in Safari rather than opened from the Home Screen (see [iPhone specifics](#iphone-specifics))
- **Room code** field, labelled "only needed the first time". The last code used is kept in `localStorage`.
- **Connect with Strava** button, using the official image from `brand/`, which is required by Strava's brand guidelines
- An area for errors ("That room code isn't right.")

On tap: `POST /auth/start` → save `connectingAt = Date.now()` in `localStorage` → `location.href = url`.

### 2. Connecting

- "Finish in Strava. If it opened somewhere else, come back here when you're done."
- A spinner and a **Start again** button
- Polls `GET /auth/status` every 2 seconds while the page is visible, and right away on `visibilitychange`:
  - `pending`: keep waiting
  - `done`: clear `connectingAt` and re-run boot
  - `expired` or `none`: clear `connectingAt` and show Join with "That sign-in didn't finish. Try again."
- Stop polling when leaving this screen.

```js
async function pollStatus() {
  const { status } = await api('/auth/status');
  if (status === 'done') { localStorage.removeItem('connectingAt'); return boot(); }
  if (status === 'expired' || status === 'none') {
    localStorage.removeItem('connectingAt');
    return renderJoin("That sign-in didn't finish. Try again.");
  }
}
const timer = setInterval(() => document.visibilityState === 'visible' && pollStatus(), 2000);
document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && pollStatus());
```

### 3. Choose name and sharing (onboarding)

- **Name on the leaderboard** (1 to 24 characters), prefilled with Strava first name and last initial ("Sam K.")
- **Checkbox, off by default:** "Show my weekly totals to the group"
  - Explanation: "Your run and walk distance, moving time and number of activities for this week. No maps, routes, heart rate or activity details. You can turn this off any time."
- **Save** → `POST /api/me` → Leaderboard
- Note: "If you don't share, you'll only see your own totals."

### 4. Leaderboard

```text
┌───────────────────────────────────────┐
│ This week          15–21 Dec   ↻  ⚙   │
│ [     Distance     ][      Time      ]│
│ (All)(Run)(Walk)                       │
├───────────────────────────────────────┤
│ 1  (SK) Sam K.             42.3 km     │
│    ████████████████████████            │
│ 2  (JL) You                38.1 km     │
│    █████████████████████               │
│ 3  (AT) Alex T.            20.4 km     │
│    ███████████                         │
│ …                                       │
├───────────────────────────────────────┤
│ You're 4.2 km behind Sam K.            │
├───────────────────────────────────────┤
│ Your activities                        │
│ Tue  Morning Run   8.2 km  View on Strava│
│ Sat  Lunch Walk    3.1 km  View on Strava│
├───────────────────────────────────────┤
│ Resets Monday 12:00 am · Updated 2 min ago│
│ [Powered by Strava logo]               │
└───────────────────────────────────────┘
```

| Element | Behaviour |
|---------|-----------|
| Metric tabs | **Sweat** (the default), **Distance**, **Time**. Sorted on the client, highest first, ties by name. Saved in `localStorage` as `board-metric`. |
| Sport chips | `all` (runs and walks together), `run`, `walk`, sent as `?sport=`. Saved in `localStorage`. |
| Rows | Rank, initials avatar (colour from the entry's `key`), nickname, value, and a bar at value ÷ leader's value |
| "You" | Your row is highlighted, with the label "You" |
| Gap line | "You're 4.2 km behind Sam K.", "Leading by 3.1 km", or "Tied with Alex T." |
| Not sharing | Instead of the list: "You're not sharing, so you only see your own totals." plus your totals and a **Join the leaderboard** button that opens Settings |
| Empty week | "No activities yet this week. First one out the door takes the lead." |
| Your activities | Only your own, with a **View on Strava** link for each (that exact text, styled as a link, per Strava's brand guidelines) |
| Footer | Reset time, "Updated x ago" (from `lastSyncAt`), and the official "Powered by Strava" logo |
| Refresh ↻ | `POST /api/sync`. On 429, show "Already up to date." Then reload the board. |

**Formatting** (with the device locale):

| Metric | Example | Rule |
|--------|---------|------|
| Distance | `42.3 km` | metres ÷ 1000, 1 decimal place |
| Moving time | `5h 07m`, `48m` | from seconds. Round to minutes first, then split into hours. |
| Sweat | `39.4 Sweat` | 1 decimal place, rounded **down**, so "30.0" only shows once 30 is reached |

### Sweat

Sweat scores runs and walks on one scale, from distance, pace and climbing ([SWEAT.md](../SWEAT.md)). Per activity, with D in km, T the moving time in minutes and H the elevation gain in metres:

    Sweat = 12·D²/T · (1 + H / (200·D))

The elevation weight is half of SWEAT.md v1.0's, since climbing data is noisy. An activity averaging over 25 km/h scores 0 (a car, bus or bike ride with the watch left on); it shows "too fast for Sweat" in **Your activities**, and its distance and time still count. See "In this app" in SWEAT.md.

1 km walked at pace 12 is 1 Sweat; 1 km run at pace 6 is 2. A week's Sweat is the sum over its activities. Runs and walks use the same formula, so logging a walk as a run earns nothing extra. The Sweat tab follows the sport filter (Run shows Sweat from runs only); target progress always counts both. Each activity in **Your activities** shows its elevation gain and Sweat.

### Group target

A card at the top of the leaderboard. A target is a number of Sweat per person per week ("20 Sweat"): everyone aims for their own 20, from runs and walks together. A new room starts at 20 (migration 0008); SWEAT.md suggests 30.

| State | Shows |
|-------|-------|
| No target | "No target yet" and **Set a target** |
| Active | "Weekly target · 30 Sweat", "2 of 6 there", your progress bar ("You 22.4 Sweat of 30 Sweat", or "✓ 39.4 Sweat"), your raw run and walk km ("Run 13.6 km · Walk 7.7 km this week"), a **?** next to "Weekly target" that opens a table of pace → Sweat per km for walks (pace 15, 12, 10) and runs (8 down to 4), with how many km you'd still need at each pace (or how many km the whole target is, once you've hit it), and **Change the target** |
| Pending proposal | Who proposed what, a chip for each person sharing with ✓ (agree), ✕ (decline) or …, "2 of 6 agree. It starts at 4 (more than half)", and **Agree** / **Decline** (or "Agree instead" / "Decline instead" to change your vote; **Withdraw** for the proposer). |

**Set or change the target** opens its own screen: a short explanation of Sweat, a Sweat field (whole numbers) with quick picks 20, 25, 30 and 40, a line saying what that is in km at the reference paces, and **Propose to the group**.

The target line (bar markers and the podium plane) shows on the **Sweat** tab with **All** selected, since the target counts runs and walks together. The ✓ next to a name means they hit it, on any tab.

### Streaks

A streak counts the weeks in a row you hit the group target. It's updated when the week closes on Monday, and goes back to 0 after a week you miss. A week with no active target doesn't change it.

- The target card shows "🔥 3-week streak. Hit it again to make it 4." (or "Locked in for this week." once you're there).
- Each standings row shows a lime 🔥N chip after the name, and the hero line adds "· 🔥 N-week streak".

### Last week (recap card)

On Monday, above the target card, a card sums up the week that just ended: "Sam K. won with 27.4 km", your place ("You: 2nd of 5 · 21.3 km · 33.1 Sweat"), "3 of 5 hit 30 Sweat. You did ✓" and your streak. **Hide** dismisses it until next Monday (stored in `localStorage` as `recap-hidden`). The server keeps those results for 2 days after the week ends, so the card is gone by Wednesday anyway.

Rules for who appears: winners are only people who shared that week **and** still share now. Someone who doesn't share sees only their own line.

### Winners

The 📅 button in the board's header opens the week-by-week history (`GET /api/history`), for people who share.

- **Most wins:** who has won the most weeks, over all time (no yearly reset), then everyone's 🏆 wins and ✓ weeks on target. Sorted by wins, then weeks on target; ties share a rank.
- **Calendar:** "This week · leading so far" first (from the board already loaded), then every closed week, newest first and grouped by month: the dates, the winner (ties show everyone), and "3 of 5 hit the target". Weeks you won have lime dates.
- A win is the most distance in a week among people sharing that week, the same rule as the Monday recap. Only people sharing now are named; a past winner who stopped sharing shows as "Not sharing now".
- People who don't share see a prompt to turn sharing on instead.

### Rooms

The room's name sits above **This week** on the board, in green with a ▾. Tapping it opens **Rooms**:

- Your rooms, the open one ticked. Tap another to switch: the board, target, People and Winners all change to that room. Each device remembers its own room.
- **Join another room**: type a room code. A room you're new to opens on its own welcome screen ("Welcome to Work crew"), where you pick your name and what you share *there*. Your other rooms keep their own choices.
- **Leave** *(room name)*, shown when you're in more than one room. To leave your last room, use Disconnect in Settings.

If you end up in no room, the app opens this screen with only the join form. Settings says which room its name and sharing switches are for.

### People

The 👥 button in the board's header opens the current room's **name**, with **Rename** (anyone in the room can change it, like a group chat; a line says who renamed it last), its **room code** (with **Copy** and, where the phone supports it, **Invite a friend** through the share sheet) and a list of everyone in the group (`GET /api/members`): avatar, nickname, the day they joined, and a **Sharing** or **Not sharing** badge. You come first, then people sharing, then the rest. Streak chips appear only if both you and they share. People who signed in but haven't picked a name yet aren't listed. A note under the list says who can see what.

**Someone's activities.** Settings has a second switch under the sharing one: **Show my activities to the group** (off by default, and only available while weekly totals are shared). When you and someone else both have it on, their row gets a › and opens a screen with their week: Sweat, distance, time and activity count, then each run and walk with its day, sport, distance, time, climb and Sweat, and a **View on Strava** link. Titles are never shown to anyone but the owner. Your own row opens what others see of yours. If you haven't turned it on but others have, a note says how many share and where to turn it on. (`GET /api/members/:key/activities`.)

### Awards

The trophy in the board's header opens **Awards**, with a red number for the ones you've earned since you last looked. Each award is a small figure modelled in three.js (`public/awards.js`; names and rules are in `public/award-list.js`). In place of one you haven't earned stands a grey padlock with a face, so nobody sees the figure first: asleep on easy ones, unimpressed on tricky ones, angry on brutal ones. Secret ones also hide their name and rule, and only give a hint.

Tapping one opens it live in 3D: it sways, and you can drag to spin it. An earned one makes a picture with your name and the date. On a phone, **Save or share** opens the share sheet, where **Save Image** puts it in Photos (a web app can't do that by itself); on a computer, **Save picture** downloads it. **Copy image** copies it to paste in a chat, where the browser allows it. The shelf is split into Easy, Tricky and Brutal. Its pictures, and the one on the share card, are image files in `public/awards/`, made from the same models with `npm run awards` (run it after changing a model, a name or a level). Without WebGL the picture shows in place of the 3D view.

### Sweat vs time / Distance vs time

Its own screen, opened from the link at the bottom of the standings (shown when at least two people sharing are active this week). What goes up the side follows the tab you came from: **Sweat vs time** from the Sweat tab, **Distance vs time** from Distance or Time. The screen has the All/Run/Walk chips (shared with the board). It's an SVG scatter plot: moving time across, Sweat or distance up, one dot per person. Your dot is lime and bigger, everyone else's grey, so identity never depends on colour alone: names sit next to the dots where they fit (right, left, above or below, otherwise left off). Higher and further left means more Sweat an hour, or a faster pace.

- Tap or focus a dot (each is a button with an `aria-label`) for a tooltip with Sweat (on Sweat vs time), distance, moving time and pace. Tap empty space to close it.
- On Sweat vs time with the sport filter on All, a dashed lime line marks the target ("Target 20 Sweat").
- With fewer than two people active for the chosen sport, it says so instead.
- The standings above are the table view of the same numbers.

### 5. Settings

- Edit nickname, toggle sharing, then **Save** (`POST /api/me`)
- **Background motion**: Auto / On / Off, kept in `localStorage` as `motion`, **On by default**. On animates the 3D background and podium even with Reduce Motion on; Auto follows the iPhone's Reduce Motion setting; Off keeps them still. Scrolling walks the background camera down the trail and narrows its field of view, spread over the whole page (taller, narrower screens walk further and zoom more, so it's as clear on a phone as on an iPad).
- **Notifications on this iPhone**: a switch. Turning it on asks for permission (from the tap, as iOS requires), subscribes with the server's VAPID key, saves the subscription (`POST /api/push/subscribe`) and sends a test notification. It explains what to do if the app isn't on the Home Screen, notifications aren't supported, permission was denied, or the server has no VAPID keys.
- **Sign out** (`POST /api/logout`): this device only. It also removes this device's push subscription.
- **Disconnect Strava and delete my data** (`POST /api/disconnect`), after a `confirm()` that explains it can't be undone
- A short privacy note: what's stored, how long it's kept, who sees it

## iPhone specifics

| Topic | What to know and do |
|-------|---------------------|
| **Installing** | iOS has no install-prompt API. Show a hint: "Tap Share, then Add to Home Screen." Since iOS 26, a site added to the Home Screen opens as a web app by default. |
| **Separate storage** | A Home Screen web app has its own cookies and `localStorage`, separate from Safari's. Tell friends to **add to Home Screen first, then sign in from the Home Screen app**. Signing in from Safari doesn't carry over. |
| **Detecting standalone mode** | `navigator.standalone === true \|\| matchMedia('(display-mode: standalone)').matches` |
| **Detecting iOS** | `/iPhone\|iPad\|iPod/.test(navigator.userAgent) \|\| (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)` |
| **Sign-in leaves the app** | Strava's page may open inside the app, in Safari or in the Strava app. The Connecting screen and `/auth/status` handle all three. |
| **Status bar and notch** | Use `viewport-fit=cover` and pad with `env(safe-area-inset-top)` and `env(safe-area-inset-bottom)`. |
| **Staying signed in** | The session cookie is set by the server (HttpOnly, `Max-Age` of 180 days). Safari's 7-day cap on script-written storage doesn't apply to it. `localStorage` could be cleared after a long gap, but only preferences live there. |
| **Push notifications** | Supported for Home Screen web apps on iOS 16.4 and later, not in Safari tabs. `Notification.requestPermission()` must be called directly from a tap. The Worker encrypts and signs pushes itself with Web Crypto (RFC 8291 and 8292), so there's no `web-push` dependency. Two kinds: "Sam K. passed you" (at most once every 3 hours per person) and the Monday recap. |

### Install hint logic

```js
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = navigator.standalone === true ||
  matchMedia('(display-mode: standalone)').matches;
const showInstallHint = isIOS && !isStandalone && !localStorage.getItem('hideInstallHint');
```

## `index.html` head

```html
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#0e1116">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Leaderboard">
<title>Weekly Leaderboard</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="icon" href="/icons/icon-192.png" type="image/png">
<link rel="stylesheet" href="/styles.css">
<script type="module" src="/app.js"></script>
```

## `manifest.webmanifest`

```json
{
  "name": "Weekly Leaderboard",
  "short_name": "Leaderboard",
  "start_url": "/",
  "scope": "/",
  "display": "standalone",
  "background_color": "#0e1116",
  "theme_color": "#0e1116",
  "icons": [
    { "src": "/icons/icon-192.png", "sizes": "192x192", "type": "image/png" },
    { "src": "/icons/icon-512.png", "sizes": "512x512", "type": "image/png" },
    { "src": "/icons/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
  ]
}
```

**Icons:** design your own. Strava's guidelines forbid using any part of a Strava logo as your app icon. The `apple-touch-icon.png` should be a full-bleed square with no transparency, because iOS rounds the corners itself.

## Service worker

Its job is a fast start and an offline fallback. It never caches API data.

```mermaid
flowchart TB
    REQ["fetch event"] --> M{"GET, same origin?"}
    M -- "no" --> PASS["Let the browser handle it"]
    M -- "yes" --> P{"Path starts with<br/>/api/, /auth/ or /webhook?"}
    P -- "yes" --> PASS
    P -- "no" --> NET["Try the network"]
    NET -- "ok" --> SAVE["Save a copy in the cache, return the response"]
    NET -- "offline" --> CACHE{"In the cache?"}
    CACHE -- "yes" --> HIT["Return the cached copy"]
    CACHE -- "no" --> SHELL["Return cached /"]
```

```js
const CACHE = 'leaderboard-v1'; // bump on every deploy that changes public/
const SHELL = ['/', '/app.js', '/styles.css', '/manifest.webmanifest',
               '/icons/icon-192.png', '/icons/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (/^\/(api|auth|webhook)(\/|$)/.test(url.pathname)) return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(e.request, copy)); }
        return res;
      })
      .catch(() => caches.match(e.request).then((hit) => hit || caches.match('/'))),
  );
});
```

Register it from `app.js` with `navigator.serviceWorker.register('/sw.js')`. The backend should serve `sw.js` with `Cache-Control: no-cache` so updates are picked up.

## How `app.js` is put together

- **State:** one plain object `{ me, board, metric, sport }`. Every change calls `render()` for the current screen.
- **DOM building:** a tiny `h(tag, props, ...children)` helper that uses `document.createElement` and `textContent`. **Never use `innerHTML` with server data**, because nicknames are typed by users. That plus the CSP (`script-src 'self'`) blocks XSS.
- **Dynamic styles:** set CSS custom properties with `el.style.setProperty('--w', '62%')` rather than `style="…"` attributes. The CSP's `style-src 'self'` blocks inline style attributes, but CSSOM changes from script are allowed.
- **API wrapper:**

```js
async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
    cache: 'no-store',
  });
  const data = await res.json().catch(() => null);
  if (res.status === 401 && !path.startsWith('/auth/')) { renderJoin(); throw new Error('signed out'); }
  if (!res.ok) throw Object.assign(new Error(data?.error || `Request failed (${res.status})`), { status: res.status });
  return data;
}
```

Every `POST` sends JSON, even an empty `{}`, because the backend rejects other content types (that's its CSRF protection).

## What `localStorage` holds

| Key | Value | Why |
|-----|-------|-----|
| `metric` | `distance` and so on | Remember the chosen tab |
| `sport` | `all` and so on | Remember the chosen chip |
| `inviteCode` | last code typed | Prefill on re-join |
| `recap-hidden-<room id>` | week start | The "Last week" card was hidden, per room |
| `connectingAt` | timestamp | Know to show Connecting after Strava |
| `hideInstallHint` | `1` | User dismissed the hint |

Nothing sensitive goes in `localStorage`. The session lives in an HttpOnly cookie that JavaScript can't read.

## Look and feel

- **Grey liquid glass.** Cards, tabs, chips and buttons are frosted glass: translucent grey (`rgb(120 120 128 / 0.16)`), `backdrop-filter: blur(28px) saturate(170%)`, a hairline white edge and a highlight along the top. Background `#1c1c1e` to `#0f0f10`, text `#f5f5f7`, secondary text at 60% opacity. Primary buttons are white-to-silver pills. "You" is marked with a pale blue tint. Strava's orange appears only on "View on Strava" links and the official button.
- **3D with three.js** (`public/scene.js`, loaded lazily, so the app works without WebGL):
  - A fixed background of a grey low-poly valley: pine trees, mountains with snowy tops, and a waterfall with mist. A trail winds through it to a lime finish flag. A glowing runner sits on the trail at your progress toward the weekly target, and the trail is lime up to that point. With no target, the runner jogs the trail on a loop. Scrolling the page walks the camera a little way down the trail.
  - A glass podium above the standings for the top three. Column heights follow the chosen metric and animate when it changes. Your column is tinted.
  - Rendering pauses while the app is hidden, and is static when `prefers-reduced-motion` is set.
  - three.js is served from `public/vendor/three.js`, a minified bundle of only the parts used (`npm run vendor:three`), because the CSP allows scripts from `'self'` only.
- **Apple's system font** (`-apple-system`), which is SF Pro on iPhone. SF Pro's licence only allows it on Apple platforms, so it isn't bundled. Other devices fall back to their system font. Use `font-variant-numeric: tabular-nums` so numbers line up.
- iOS-style switch for the sharing toggle, large tap targets (44 px or more), `max-width: 560px` centred, and safe-area padding.
- Respect `prefers-reduced-motion` for any animation.
