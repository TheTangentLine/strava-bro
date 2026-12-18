# Weekly Leaderboard: design docs

A private weekly leaderboard for a group of friends who all use Strava and iPhones.

- **Frontend:** a web app your friends add to their iPhone Home Screen. No App Store, no Mac, no fees.
- **Backend:** a Cloudflare Worker with a D1 (SQLite) database, on the free plan. Always on, HTTPS built in, nothing to run at home.
- **Data:** pulled from the Strava API with each friend's permission. Only this week's totals are shared, and only by people who opt in.
- **Extras:** a weekly run + walk target the group votes on, a history of every week's winner, streaks for weeks in a row on target, a Monday recap of last week, and push notifications when someone passes you.

> **About the name:** Strava's brand guidelines don't allow "Strava" in your app's name. "Weekly Leaderboard" is a placeholder, so pick your own.

## Screenshots

Grey liquid glass over a low-poly 3D valley (three.js), with lime accents. Shown with the demo's made-up friends (`npm run demo`).

### Join

Enter the invite code and connect with Strava. Sign in from the Home Screen app, not Safari.

<p align="center"><img src="docs/screenshots/join.jpg" width="300" alt="Join screen: invite code and Connect with Strava"></p>

### Last week and the group target

On Monday a card sums up last week: who won, and how many hit the target. Below it is this week's target (a run distance and a walk distance each), and a new proposal that starts once more than half agree.

<p align="center"><img src="docs/screenshots/board.jpg" width="300" alt="Board: last week recap card, weekly target and a pending proposal with votes"></p>

### Podium

Your total and place, with a 3D podium. The lime plane marks the target.

<p align="center"><img src="docs/screenshots/podium.jpg" width="300" alt="Podium: your distance, place and a 3D podium with the target plane"></p>

### Standings and streaks

Everyone sharing, ranked. With the Run or Walk filter, a marker shows that part of the target. A ✓ means they reached it, and 🔥N counts the weeks in a row on target. Only you see your own activities.

<p align="center"><img src="docs/screenshots/standings.jpg" width="300" alt="Standings with target markers, checkmarks and streak chips, then your activities"></p>

### Distance vs time

Tap **Distance vs time →** under the standings. One dot per person: moving time across, distance up, so pace shows at a glance. Your dot is lime, with the target as a dashed line. Tap a dot for distance, time and pace.

<p align="center"><img src="docs/screenshots/chart.jpg" width="300" alt="Scatter chart of distance against moving time, one labelled dot per person, with a dashed target line"></p>

### Winners

Tap 📅 for every week's winner, month by month, and who has won the most.

<p align="center"><img src="docs/screenshots/winners.jpg" width="300" alt="Winners: most wins summary and each week's winner by month"></p>

### Time

The same board by moving time.

<p align="center"><img src="docs/screenshots/time.jpg" width="300" alt="Standings by moving time"></p>

### Propose a target

Set a run distance and a walk distance (or just one). It starts once more than half of the people sharing agree.

<p align="center"><img src="docs/screenshots/target-editor.jpg" width="300" alt="Proposing a new weekly target"></p>

### People

The room code to invite a friend, then everyone in the group, whether they share, and when they joined. Tap 👥 at the top of the board.

<p align="center"><img src="docs/screenshots/people.jpg" width="300" alt="People screen: everyone in the group with a Sharing badge and joined date"></p>

### Settings and notifications

Your name, sharing, and notifications: get a push when someone passes you, and the Monday recap.

<p align="center"><img src="docs/screenshots/settings.jpg" width="300" alt="Settings: nickname, sharing, notifications switch, sign out"></p>

## At a glance

```mermaid
flowchart LR
    P["Friends' iPhones<br/>Home Screen web app"] <--> B["Cloudflare Worker<br/>static files + API"]
    B <--> D[("D1 database")]
    B -- "API calls" --> S["Strava"]
    S -- "webhooks" --> B
    P -. "sign in" .-> S
```

## Running it

```bash
npm install
npm run demo                   # http://localhost:3000 with made-up friends and a fake Strava (invite code: demo)
npm test                       # unit and end-to-end tests: the Worker in Node, on a D1 shim, against a mock Strava
npm run smoke                  # the same flows on the real Workers runtime (wrangler dev + local D1)
```

To run it against a real Strava app locally:

```bash
cp .dev.vars.example .dev.vars # fill in the Strava app, invite code; BASE_URL=http://localhost:8787
npm run db:migrate:local
npm run dev                    # wrangler dev on http://localhost:8787
```

Strava always allows `localhost` as a callback. Deploying to Cloudflare (free) is in [Cloudflare Workers + D1, section 7](docs/11-cloudflare-workers.md#7-deploying-step-by-step): create the D1 database, `npm run db:migrate:remote`, set three secrets, `npm run deploy`, then `npm run webhook:create`.

| Path | What's there |
|------|--------------|
| `src/` | The Worker: entry point, Hono app, cron jobs, config, D1 helper, Strava client, sync, leaderboard, group target |
| `migrations/` | D1 schema, applied in order by Wrangler (and by the test shim) |
| `public/` | The Home Screen web app (no build step), plus `_headers`. `vendor/three.js` is a trimmed three.js bundle made by `npm run vendor:three`. |
| `wrangler.jsonc` | Worker, static assets, D1 binding, crons and non-secret settings |
| `dev/` | Node-only helpers for tests and the demo: a D1 shim over SQLite and a host that routes like Cloudflare |
| `scripts/` | `webhook.js` (`npm run webhook:create`, `webhook:view`, `webhook:delete`), `smoke.js`, `demo.js` |
| `test/` | Mock Strava server, unit tests, end-to-end tests |

## The docs

| # | Doc | What's in it |
|---|-----|--------------|
| 1 | [Architecture](docs/01-architecture.md) | Components, backend modules, repo layout, tech choices and the reasons for them |
| 2 | [Flows](docs/02-flows.md) | Sequence diagrams: joining, uploading an activity, viewing, background jobs, leaving |
| 3 | [Home Screen web app](docs/03-web-app.md) | Screens, state machine, iPhone quirks, manifest, service worker, UI details |
| 4 | [Backend API](docs/04-backend-api.md) | Every route with request and response shapes, errors, middleware |
| 5 | [Data model](docs/05-data-model.md) | SQLite schema, ER diagram, retention rules, key queries |
| 6 | [Strava integration](docs/06-strava-integration.md) | App setup, OAuth, tokens, webhooks, rate limits, API terms and brand rules |
| 7 | [Deployment (Ubuntu)](docs/07-deployment.md) | The earlier self-hosted Node version: Ubuntu, tunnel, systemd. Superseded by doc 11. |
| 8 | [Security and privacy](docs/08-security-and-privacy.md) | Sessions, CSRF, XSS, secrets, invite code, data minimisation |
| 9 | [Testing](docs/09-testing.md) | Mock Strava server, test cases, manual iPhone checklist |
| 10 | [Build plan](docs/10-build-plan.md) | Milestones in order, with a checklist for each |
| 11 | [Cloudflare Workers + D1](docs/11-cloudflare-workers.md) | **How it's hosted and deployed**: architecture, free-plan limits, each module on Workers, D1 migrations, crons, deploy steps, tests |

## Reading order

If you're about to build it, read **Architecture**, then **Flows**, then **Build plan**. Use the rest as reference while you work.

## Key facts

| Thing | Value |
|-------|-------|
| Group size | 6 people (Strava lets you self-upgrade to 10 athletes, no review needed) |
| Week | Monday 00:00 to Monday 00:00 in `Australia/Brisbane` (configurable) |
| Strava scope requested | `activity:read` only |
| Data kept | This week's activities, and only the fields the leaderboard needs |
| Longest Strava data is cached | 7 days (Strava API Policy) |
| Strava read limit after upgrading to 10 athletes | 200 requests per 15 min, 2,000 per day |
| Expected usage | Roughly 100 requests a day for 6 people |

## Before you start

- [ ] A Strava API application created at <https://www.strava.com/settings/api>
- [ ] Athlete capacity upgraded from 1 to 10 in the Strava API settings dashboard
- [ ] Node.js 22 or newer on your Ubuntu machine
- [ ] A public HTTPS hostname: Tailscale Funnel (free, no domain needed) or Cloudflare Tunnel (needs a domain on Cloudflare)
- [ ] Official "Connect with Strava" button and "Powered by Strava" logo downloaded from <https://developers.strava.com/downloads/>

## A note on Strava's terms

Strava's API Policy (section 2.3) says one user's Strava data should only be shown to that user. A shared leaderboard is a grey area. This design narrows the risk:

- Sharing is opt-in and off by default.
- Only weekly totals are shared.
- The group is closed and invite-only.
- Data is purged weekly.

It doesn't remove the risk, though. Before you rely on it, email <developers@strava.com> describing the app, and get a yes in writing. See [Strava integration: terms](docs/06-strava-integration.md#7-api-terms-and-how-this-design-fits).

## Viewing the diagrams

The diagrams are [Mermaid](https://mermaid.js.org/) code blocks. They render automatically on GitHub, GitLab and in VS Code's Markdown preview (with the "Markdown Preview Mermaid Support" extension). You can also paste one into <https://mermaid.live>.
