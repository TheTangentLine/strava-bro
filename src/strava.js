// Strava OAuth, token refresh and API calls. See docs/06-strava-integration.md.
// On Workers there's no shared memory between requests, so the "one refresh at a time"
// rule uses a lease row in D1, and the 429 backoff lives in app_state.

export class StravaError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const REFRESH_MARGIN_S = 120; // refresh when the access token expires within 2 minutes
const PER_PAGE = 100;
const LEASE_MS = 20_000; // how long one invocation may hold the refresh lease
const WAIT_STEP_MS = 300; // while someone else refreshes, check D1 this often…
const WAIT_STEPS = 16; // …this many times (about 5 s)
const TIMEOUT_MS = 15_000;
const BLOCKED_KEY = 'strava_blocked_until';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowS = () => Math.floor(Date.now() / 1000);
const fresh = (row) => row.expires_at - nowS() > REFRESH_MARGIN_S;

export function createStrava({ config, db, log = console }) {
  let blockedUntil = null; // read from app_state once per invocation

  function authorizeUrl(state) {
    const params = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: `${config.baseUrl}/auth/callback`,
      response_type: 'code',
      approval_prompt: 'auto',
      scope: 'activity:read',
      state,
    });
    return `${config.stravaOAuthBase}/authorize?${params}`;
  }

  async function tokenRequest(fields) {
    const res = await request(`${config.stravaOAuthBase}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: config.clientId,
        client_secret: config.clientSecret,
        ...fields,
      }),
    });
    if (!res.ok) throw new StravaError(`Strava token request failed (${res.status})`, res.status);
    return res.json();
  }

  /** Exchanges a one-time code for tokens. Returns Strava's response (tokens and athlete). */
  function exchangeCode(code) {
    return tokenRequest({ code, grant_type: 'authorization_code' });
  }

  /**
   * A valid access token for the athlete, refreshing it first if needed.
   * `force` refreshes even if the stored token looks valid (after a 401).
   */
  async function accessToken(athleteId, { force = false } = {}) {
    const current = await db.one('SELECT access_token, expires_at FROM athletes WHERE id = ?', athleteId);
    if (!current) throw new StravaError('Unknown athlete', 404);
    if (!force && fresh(current)) return current.access_token;

    // Take the lease. RETURNING gives us the newest refresh token in the same call:
    // Strava may have rotated it if someone else refreshed a moment ago.
    const now = Date.now();
    const leased = await db.one(
      `UPDATE athletes SET refresh_lock_until = ?
        WHERE id = ? AND (refresh_lock_until IS NULL OR refresh_lock_until < ?)
        RETURNING access_token, refresh_token, expires_at`,
      now + LEASE_MS, athleteId, now,
    );

    if (leased) {
      // Someone refreshed between our first read and the lease: use theirs.
      if (leased.access_token !== current.access_token && fresh(leased)) {
        await db.run('UPDATE athletes SET refresh_lock_until = NULL WHERE id = ?', athleteId);
        return leased.access_token;
      }
      try {
        const data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: leased.refresh_token });
        if (!data.access_token || !Number.isFinite(Number(data.expires_at))) {
          throw new StravaError('Unexpected token refresh response', 502);
        }
        // The refresh token can change. Always store the newest one, and release the lease.
        await db.run(
          `UPDATE athletes SET access_token = ?, refresh_token = ?, expires_at = ?, refresh_lock_until = NULL
            WHERE id = ?`,
          data.access_token, data.refresh_token || leased.refresh_token, Number(data.expires_at), athleteId,
        );
        return data.access_token;
      } catch (err) {
        await db.run('UPDATE athletes SET refresh_lock_until = NULL WHERE id = ?', athleteId).catch(() => {});
        throw err;
      }
    }

    // Another invocation holds the lease. Wait for its new token.
    for (let i = 0; i < WAIT_STEPS; i++) {
      await sleep(WAIT_STEP_MS);
      const row = await db.one(
        'SELECT access_token, expires_at, refresh_lock_until FROM athletes WHERE id = ?', athleteId);
      if (!row) throw new StravaError('Unknown athlete', 404);
      if (row.access_token !== current.access_token && fresh(row)) return row.access_token;
      if (!row.refresh_lock_until) break; // released without a new token: the refresh failed
    }
    throw new StravaError('Token refresh is taking too long', 503);
  }

  async function apiGet(athleteId, pathAndQuery) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await accessToken(athleteId, { force: attempt > 0 });
      const res = await request(`${config.stravaApiBase}${pathAndQuery}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401 && attempt === 0) continue; // refresh once, then retry
      if (!res.ok) throw new StravaError(`Strava API ${res.status}`, res.status);
      return res.json();
    }
    throw new StravaError('Strava API 401', 401);
  }

  /** All of the athlete's activities that started after `afterSeconds` (epoch s). */
  async function listActivitiesAfter(athleteId, afterSeconds) {
    const all = [];
    for (let page = 1; ; page++) {
      const batch = await apiGet(
        athleteId,
        `/athlete/activities?after=${afterSeconds}&per_page=${PER_PAGE}&page=${page}`,
      );
      if (!Array.isArray(batch)) throw new StravaError('Unexpected Strava response', 502);
      all.push(...batch);
      if (batch.length < PER_PAGE) return all;
    }
  }

  /**
   * Whether Strava still accepts this athlete's tokens: true, or false when it refuses them
   * (they revoked access). Throws when Strava can't be asked (offline, rate limited).
   * Used to confirm a deauthorisation webhook before deleting anyone's data, since webhooks
   * aren't signed.
   */
  async function stillAuthorized(athleteId) {
    try {
      await apiGet(athleteId, '/athlete/activities?per_page=1');
      return true;
    } catch (err) {
      if (err instanceof StravaError && (err.status === 400 || err.status === 401)) return false;
      throw err;
    }
  }

  function getActivity(athleteId, activityId) {
    return apiGet(athleteId, `/activities/${encodeURIComponent(activityId)}`);
  }

  /** Revokes a token (which revokes both access and refresh). Throws on failure. */
  async function revokeToken(token) {
    const basic = btoa(`${config.clientId}:${config.clientSecret}`);
    const res = await request(`${config.stravaOAuthBase}/revoke`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ token, token_type_hint: 'access_token' }),
    });
    if (!res.ok) throw new StravaError(`Strava revoke failed (${res.status})`, res.status);
  }

  async function isBlocked() {
    if (blockedUntil === null) {
      const row = await db.one('SELECT value FROM app_state WHERE key = ?', BLOCKED_KEY);
      blockedUntil = row ? Number(row.value) || 0 : 0;
    }
    return Date.now() < blockedUntil;
  }

  async function request(url, init) {
    if (await isBlocked()) {
      throw new StravaError('Strava rate limit reached, backing off', 429);
    }
    db.budget.used++;
    let res;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      throw new StravaError(`Couldn't reach Strava: ${err.message}`, 503);
    }
    await checkRateLimits(res);
    return res;
  }

  async function checkRateLimits(res) {
    if (res.status === 429) {
      const quarter = 15 * 60 * 1000;
      blockedUntil = Math.ceil((Date.now() + 1) / quarter) * quarter;
      log.warn(`Strava returned 429. Backing off until ${new Date(blockedUntil).toISOString()}`);
      await db.run(
        'INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        BLOCKED_KEY, String(blockedUntil),
      ).catch((err) => log.error(`Couldn't save the Strava backoff: ${err.message}`));
      return;
    }
    for (const [usageHeader, limitHeader, label] of [
      ['x-ratelimit-usage', 'x-ratelimit-limit', 'overall'],
      ['x-readratelimit-usage', 'x-readratelimit-limit', 'read'],
    ]) {
      const usage = res.headers.get(usageHeader)?.split(',').map(Number);
      const limit = res.headers.get(limitHeader)?.split(',').map(Number);
      if (!usage || !limit) continue;
      for (const [i, window] of ['15-minute', 'daily'].entries()) {
        if (limit[i] > 0 && usage[i] / limit[i] > 0.8) {
          log.warn(`Strava ${label} ${window} rate limit at ${usage[i]}/${limit[i]}`);
        }
      }
    }
  }

  return { authorizeUrl, exchangeCode, accessToken, listActivitiesAfter, getActivity, stillAuthorized, revokeToken };
}
