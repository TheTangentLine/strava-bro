# 6. Strava integration

Official references:
[Authentication](https://developers.strava.com/docs/authentication/) ·
[Webhooks](https://developers.strava.com/docs/webhooks/) ·
[Rate limits](https://developers.strava.com/docs/rate-limits/) ·
[API reference](https://developers.strava.com/docs/reference/) ·
[Brand guidelines](https://developers.strava.com/guidelines/) ·
[API Agreement](https://www.strava.com/legal/api) ·
[API Policy](https://www.strava.com/legal/api_policy)

## 1. Create the API application

Go to <https://www.strava.com/settings/api>.

| Field | Value |
|-------|-------|
| Application name | Your app's name. **It must not contain "Strava".** |
| Category | Whatever fits (for example "Social") |
| Website | Your `BASE_URL` |
| Authorization Callback Domain | **Host only**, no `https://` and no path: `your-box.your-tailnet.ts.net` or `leaderboard.example.com`. For local development you don't need to change it, because `localhost` and `127.0.0.1` are always allowed. |

Put the **Client ID** in `wrangler.jsonc` (`vars`), and the **Client Secret** in a Worker secret (`npx wrangler secret put STRAVA_CLIENT_SECRET`) and in `.dev.vars` for local development. The secret must never reach the browser.

## 2. Raise athlete capacity from 1 to 10

New apps start in **Single Player Mode**: capacity 1, which means only you. Once the app is set up, raise it to 10 from the **API Settings dashboard**. No review is needed for that step.

| Access | Athletes | Read limit | Overall limit |
|--------|----------|------------|---------------|
| Single Player Mode (default) | 1 | 100 per 15 min, 1,000 per day | 200 per 15 min, 2,000 per day |
| After the self-serve upgrade | 10 | 200 per 15 min, 2,000 per day | 400 per 15 min, 4,000 per day |
| More than 10 | Needs Strava's review | Higher | Higher |

The 15-minute windows reset at :00, :15, :30 and :45. The daily window resets at midnight UTC.

## 3. OAuth

```mermaid
sequenceDiagram
    autonumber
    participant A as App
    participant B as Backend
    participant S as Strava OAuth

    A->>S: GET /oauth/authorize?client_id&redirect_uri&response_type=code&approval_prompt=auto&scope=activity:read&state
    S-->>A: Redirect to redirect_uri?code&scope&state (or error=access_denied)
    A->>B: GET /auth/callback?code&scope&state
    B->>S: POST /oauth/token (client_id, client_secret, code, grant_type=authorization_code)
    S-->>B: access_token, refresh_token, expires_at, expires_in, athlete, scope
    Note over B: Later, when the access token is nearly expired
    B->>S: POST /oauth/token (client_id, client_secret, grant_type=refresh_token, refresh_token)
    S-->>B: access_token, refresh_token (may be new), expires_at
    Note over B: When someone disconnects
    B->>S: POST /oauth/revoke (HTTP Basic client_id:client_secret, token)
    S-->>B: 200
```

### Authorize URL

```text
https://www.strava.com/oauth/authorize
  ?client_id=12345
  &redirect_uri=https://your-box.your-tailnet.ts.net/auth/callback
  &response_type=code
  &approval_prompt=auto
  &scope=activity:read
  &state=<random>
```

- **Scope:** request only `activity:read`. It covers activities visible to Everyone and Followers, which is what a group leaderboard should count, and it's the scope activity webhooks need. "Only You" activities stay out.
- **Check the returned `scope`.** The user can untick permissions on Strava's page. If `activity:read` isn't in the callback's `scope`, refuse politely.
- The `code` is short-lived and single-use.

### Token exchange

```bash
curl -X POST https://www.strava.com/oauth/token \
  -d client_id=$STRAVA_CLIENT_ID \
  -d client_secret=$STRAVA_CLIENT_SECRET \
  -d code=$CODE \
  -d grant_type=authorization_code
```

The response includes `access_token`, `refresh_token`, `expires_at` (epoch seconds), `expires_in`, `scope` and `athlete` (`id`, `firstname`, `lastname`, and more).

### Refreshing

- Access tokens last **six hours**.
- Refresh when `expires_at` is less than 2 minutes away, or after any 401.
- **The refresh token can change. Always store the newest one**, because the old one stops working right away.
- If two requests need a refresh at the same moment, share one in-flight refresh per athlete (a `Map<athleteId, Promise>`), so they don't race and invalidate each other.

### Revoking

Use the **revoke** endpoint. The older `/oauth/deauthorize` is legacy, and Strava says revoke is the only option from 1 June 2027.

```bash
curl -X POST https://www.strava.com/oauth/revoke \
  -u "$STRAVA_CLIENT_ID:$STRAVA_CLIENT_SECRET" \
  -d token=$ACCESS_TOKEN \
  -d token_type_hint=access_token
```

It returns 200 with an empty body, even if the token wasn't found. Revoking one token type also revokes the other. A 503 is safe to retry.

## 4. Activities endpoints

| Call | Use |
|------|-----|
| `GET /api/v3/athlete/activities?after=<epoch s>&per_page=100&page=N` | Full sync of this week. Page until a page has fewer than 100 items. |
| `GET /api/v3/activities/{id}` | Fetch one activity after a webhook event |

Send `Authorization: Bearer <access_token>` with each call. For `after`, use the week start in epoch seconds minus 1.

## 5. Webhooks

One subscription per **application** covers every athlete who authorised it.

### Manage the subscription

Your Worker must be deployed and reachable at `BASE_URL` first, because Strava checks the callback during creation. The easy way is `npm run webhook:create` (see [Cloudflare Workers + D1, 7.4](11-cloudflare-workers.md#74-register-the-webhook-once)). By hand:

```bash
# Create (form data, not JSON)
curl -X POST https://www.strava.com/api/v3/push_subscriptions \
  -F client_id=$STRAVA_CLIENT_ID \
  -F client_secret=$STRAVA_CLIENT_SECRET \
  -F callback_url=$BASE_URL/webhook \
  -F verify_token=$STRAVA_WEBHOOK_VERIFY_TOKEN
# → {"id": 120475}   put this in wrangler.jsonc vars as STRAVA_SUBSCRIPTION_ID, then deploy

# View
curl -G https://www.strava.com/api/v3/push_subscriptions \
  -d client_id=$STRAVA_CLIENT_ID \
  -d client_secret=$STRAVA_CLIENT_SECRET

# Delete (returns 204)
curl -X DELETE "https://www.strava.com/api/v3/push_subscriptions/120475?client_id=$STRAVA_CLIENT_ID&client_secret=$STRAVA_CLIENT_SECRET"
```

Check for an existing subscription before creating one, and delete it if its URL is wrong. A small `scripts/webhook.js` with `create`, `view` and `delete` commands saves retyping these.

### The validation request

```text
GET /webhook?hub.mode=subscribe&hub.challenge=15f7d1a91c1f40f8a748fd134752feb3&hub.verify_token=STRAVA
```

Reply **within 2 seconds** with `200`, `Content-Type: application/json` and this body:

```json
{ "hub.challenge": "15f7d1a91c1f40f8a748fd134752feb3" }
```

### Events

| Field | Meaning |
|-------|---------|
| `object_type` | `activity` or `athlete` |
| `object_id` | Activity ID or athlete ID |
| `aspect_type` | `create`, `update` or `delete` |
| `updates` | For activity updates: `title`, `type`, `private`. For a deauth: `{ "authorized": "false" }` |
| `owner_id` | Athlete ID |
| `subscription_id` | Your subscription |
| `event_time` | Epoch seconds |

What Strava sends:

- Activity created, deleted, or its title, type or privacy changed
- An athlete revoking access
- **With `activity:read`:** an activity switched to "Only You" arrives as a **delete**, and switched back as a **create**
- One save can produce several events, so handlers must be idempotent

**Acknowledge with 200 within 2 seconds, then do the work.** Without a 200, Strava tries three times in total, then drops that event.

## 6. Rate-limit budget for 6 friends

| Source | Requests per day (rough) |
|--------|--------------------------|
| Catch-up sync: 6 athletes × 4 runs | 24 |
| Webhook fetches: about 12 activities, with a few events each | 15–40 |
| Sign-ins and Refresh taps | 10–30 |
| **Total** | **about 50–100**, against 2,000 read requests per day |

Read the `X-RateLimit-Usage` and `X-ReadRateLimit-Usage` headers (format `15min,daily`) and log a warning above 80%. On a 429, back off until the next 15-minute boundary.

## 7. API terms and how this design fits

| Rule (Strava API Agreement and Policy) | How this design handles it |
|----------------------------------------|----------------------------|
| A user's Strava data may only be shown to that user (Policy 2.3), and not shared with other users without explicit consent | **Grey area for any leaderboard.** Sharing is opt-in, off by default and can be turned off any time. Only weekly totals are shared, within a closed, invite-only group of 6. Individual activities (stats only, no titles) are shown only between two people who have both turned on a second opt-in, also off by default. Strava staff haven't publicly said whether that's enough. **Email developers@strava.com and get a written yes.** |
| No caching of Strava data for longer than 7 days (Policy 6.2) | Only this week is stored. A purge every 15 minutes also enforces "fetched less than 7 days ago". |
| No processing or sharing of Strava data in aggregated, de-identified or anonymised form for analytics (Policy 5.4) | No analytics, and nothing de-identified. Totals are per named person, shown only to the group that opted in. Mention this when you email Strava too, since developers have asked how 5.4 applies to leaderboards. |
| No use of Strava data for AI or ML models | None |
| Respect privacy choices | `activity:read` only, "Only You" activities excluded, delete events honoured |
| Delete data when access ends | Disconnect and deauth webhook both delete everything for that athlete |
| Webhooks rather than polling | Yes, plus a light catch-up (a cron every 15 minutes, each athlete at most every 6 hours) |

## 8. Brand guidelines checklist

Download assets from <https://developers.strava.com/downloads/>: `1.1-Connect-with-Strava-Buttons.zip` and `1.2-Strava-API-Logos.zip`.

- [ ] Use the official **"Connect with Strava"** button (orange or white, 48 px tall, or 96 px @2x) for sign-in, linking to `https://www.strava.com/oauth/authorize`
- [ ] Show the official **"Powered by Strava"** logo where Strava data appears (the footer is fine)
- [ ] Use the exact text **"View on Strava"** for links to activities, styled as a link (bold, underlined, or orange `#FC5200`)
- [ ] Don't put "Strava" in the app's name, and don't suggest Strava made or endorses it
- [ ] Don't use any part of a Strava logo as your app icon
- [ ] Don't modify, recolour or animate the logos, and don't make them more prominent than your own name
- [ ] Describe the link as "Powered by Strava" or "Compatible with Strava", nothing else
