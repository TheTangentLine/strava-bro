# 8. Security and privacy

It's a small app for friends, but it holds their Strava tokens. These are the measures that matter, and why.

## Threats and how they're handled

| Threat | Mitigation |
|--------|------------|
| Someone finds the URL and joins | A room code is required for first sign-in, and to join any other room. 20 wrong attempts in an hour locks `/auth/start` for that hour. Strava's 10-athlete cap is a backstop. |
| Stolen client secret | A Worker secret on Cloudflare (encrypted, can't be read back), and `.dev.vars` locally (gitignored). Never sent to the browser, never in `wrangler.jsonc`. |
| Stolen session cookie | `HttpOnly` (JavaScript can't read it), `Secure`, `SameSite=Lax`. Stored as a SHA-256 hash in the DB, so a DB leak doesn't hand out live sessions. |
| CSRF (another site making requests as you) | `SameSite=Lax` cookies, and every `POST` must be `application/json`. Browsers can't send that cross-site without a CORS preflight, and the server never approves one. |
| XSS through nicknames or activity names | The frontend builds DOM with `textContent`, never `innerHTML`, for server data. CSP `script-src 'self'` blocks injected scripts. Callback pages escape everything. |
| OAuth CSRF or login mix-up | Random `state` per sign-in, checked on callback, expires after 15 minutes |
| Hijacking a sign-in from a leaked callback URL | The session is only given to whoever holds the separate `claim` cookie (`pl`), which never appears in a URL |
| Fake webhook events | The subscription is set up with a secret `verify_token`. Events with the wrong `subscription_id` are dropped. Strava doesn't sign webhooks, and the subscription id is in `wrangler.jsonc` (public if the repo is), so nothing is trusted from the event itself: activity events, deletes included, are checked by fetching the activity from Strava, and a deauthorisation only deletes someone once Strava refuses their tokens. A fake event can't inject or delete data, only cause an extra API call. |
| Direct access to the backend | There's no server to reach: the Worker is public HTTPS by design, and every route checks the room code, session (and room membership) or webhook subscription. D1 is reachable only through the Worker's binding. |
| Leaking Strava athlete IDs to friends | The board uses a hashed `key`, not the athlete ID |
| Stale tokens after someone leaves | Disconnect revokes at Strava and deletes the row. The deauth webhook does the same. |
| A big request body as DoS | JSON bodies capped at 10 kB (20 kB for webhooks) |

## Secrets checklist

- [ ] `.dev.vars` is in `.gitignore`; production secrets are set with `wrangler secret put`, never in `wrangler.jsonc` (a unit test checks `vars`)
- [ ] `STRAVA_WEBHOOK_VERIFY_TOKEN` and room codes are random and not reused
- [ ] Session tokens and claims come from `crypto.randomBytes(32)`, never `Math.random()`
- [ ] Compare secrets with `crypto.timingSafeEqual`
- [ ] Only you have access to the Cloudflare account. Any `wrangler d1 export` file is private and deleted within 7 days
- [ ] Never log tokens, codes or cookies
- [ ] `VAPID_PRIVATE_KEY` is a secret (`wrangler secret put`). Push endpoints only go to Apple, Google, Mozilla or Microsoft push hosts, so a subscription can't make the Worker call arbitrary URLs

## Privacy: what's stored and who sees it

| Data | Stored? | Who can see it | How long |
|------|---------|----------------|----------|
| Strava athlete ID | Yes | Nobody in the app (internal key only) | Until they leave |
| Strava first name and last initial | Only as the default nickname, which they can change | Everyone in the group sees the nickname, whether they share and the day they joined (People screen). Totals only if they opt in. | Until they leave |
| Profile photo, email, home location | **No** | — | — |
| Access and refresh tokens | Yes | Server only | Until they leave |
| Run and walk sport type, start time, distance, moving time, total elevation gain | Yes, this week only | Owner. **Weekly totals only** (distance, time, Sweat) to the group if they opt in. | Until the week ends, 7 days at most |
| Activity name | Yes, this week only | **Owner only** | Same as above |
| Each activity's day, sport, distance, time, climb and Sweat | Yes, this week only | Owner. Also people in the group, only if you turn on **Show my activities to the group** (a second opt-in, off by default, needs sharing totals on) **and** they've turned it on too. | Same as above |
| Each activity's country and its local time's distance from UTC, and whether Strava lists it as a group activity (for awards) | Yes, this week only. The country is worked out from the activity's time zone, never from coordinates. | Server only | Same as above |
| How far your latest run or walk was from UTC (`athletes.utc_offset`) | Yes, one number | Server only. The group only sees when the week closes. | Until you leave |
| Countries where you got 20 Sweat in a week (`award_countries`) | Two at most | Server only | Until you earn The Traveller, or leave |
| Rides, swims and other sports, elevation profiles or streams | **No** | — | — |
| Maps, routes, GPS, heart rate, power, photos | **No** | — | — |
| "Only You" activities | **No** (not requested) | — | — |
| Last week's totals and whether you hit the target (`weekly_results`) | Yes, for the Monday recap | Owner. Group sees them only if you shared then **and** share now. | 2 days after the week ends (9 days at most after the activity) |
| Streak (weeks in a row on target) | A single number, no history | Group, if you share | Until you leave |
| Whether you won each week and hit the target | Two yes/no flags per week, no distances | Group, if you share | Until you leave |
| Push subscription (endpoint and keys from your phone) | Only if you turn notifications on | Server only | Until you turn them off, sign out, or the push service says it's gone |

Each room's code is shown to its members on the People screen, so anyone in a room can invite a friend to it. If a code leaks, change it with `npm run room -- code <room> <new code>`: members stay in, and only the new code lets people in.

**Rooms keep people apart.** Your name, sharing switches, streak, votes and winners are per room. People only see each other in a room they're both in: a board, People list, target vote or activity list never shows anyone from another room, and an overtake alert only goes to someone sharing in a room you share in, using your name there. What you share in one room isn't shared in another unless you turn it on there too. The exception is awards: they belong to your account, so one you won in one room also shows to people you share with in another (without saying which room). Only the owner can create rooms. Anyone in a room can rename it; the People screen shows who did it last.

## Consent design

- Sharing is **off by default**. The onboarding checkbox says exactly what's shared.
- People who don't share see only their own totals, not anyone else's.
- Sharing can be switched off any time in Settings, and takes effect on the next load.
- **Disconnect** deletes everything immediately and revokes Strava access.

## Privacy note for the Settings screen

> **What this app keeps:** your Strava sign-in tokens, the name you chose, and this week's runs and walks (sport, start time, distance, moving time, elevation gain, title, which country and local time, and whether Strava lists it as a group activity). For The Traveller award it also remembers which countries you got 20 Sweat in, until you earn it. It doesn't keep rides or other sports, maps, routes, GPS locations, heart rate or photos, and it skips "Only You" activities.
>
> **Who sees what:** everyone in the group can see your name and whether you share (on the People screen). If you share, the group sees your weekly totals, your streak and the awards they earned you. Your individual activities stay private, unless you also turn on “Show my activities to the group”: then people who turned it on too can see each run and walk (day, sport, distance, time, climb and Sweat, never titles), and the awards you got for single activities. Awards belong to your account, so one you won in another room shows too.
>
> **How long:** activities are deleted when the week ends. Last week's totals stay 2 more days for the Monday recap. The time zone of your latest run or walk is kept, to know when everyone's week is over. Your streak is kept as a single number, and whether you won each week and hit the target, as yes/no flags. Awards are kept as a name and a date, never the activity. Disconnecting deletes everything straight away.
>
> **Where:** on Cloudflare (Workers and D1), which hosts the app. Cloudflare's own backups of the database expire after 7 days.
