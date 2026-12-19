// Reads settings from the Worker's env (vars in wrangler.jsonc, secrets from
// `wrangler secret put`, or .dev.vars locally). Fails fast with a clear message.

const REQUIRED = [
  'BASE_URL',
  'STRAVA_CLIENT_ID',
  'STRAVA_CLIENT_SECRET',
  'STRAVA_WEBHOOK_VERIFY_TOKEN',
];

export class ConfigError extends Error {}

const cache = new WeakMap();

/** loadConfig, cached per env object (the Worker gets the same env on every request). */
export function configFor(env) {
  let config = cache.get(env);
  if (!config) {
    config = loadConfig(env);
    cache.set(env, config);
  }
  return config;
}

export function loadConfig(env = {}) {
  const str = (k) => (env[k] === undefined || env[k] === null ? '' : String(env[k]).trim());
  const missing = REQUIRED.filter((k) => !str(k));
  if (missing.length) {
    throw new ConfigError(
      `Missing settings: ${missing.join(', ')}. Put vars in wrangler.jsonc and secrets in .dev.vars `
      + '(local) or `wrangler secret put` (Cloudflare).',
    );
  }

  const baseUrl = str('BASE_URL').replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError(`BASE_URL isn't a valid URL: ${baseUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ConfigError('BASE_URL must start with https:// (or http:// for local development).');
  }

  const timeZone = str('LEADERBOARD_TZ') || 'Australia/Brisbane';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    throw new ConfigError(`LEADERBOARD_TZ isn't a known time zone: ${timeZone}`);
  }

  const reconcileHours = numSetting(str('RECONCILE_HOURS'), 6, 'RECONCILE_HOURS');
  const subscriptionId = str('STRAVA_SUBSCRIPTION_ID')
    ? intSetting(str('STRAVA_SUBSCRIPTION_ID'), 'STRAVA_SUBSCRIPTION_ID')
    : null;

  return {
    baseUrl,
    secureCookies: parsed.protocol === 'https:',
    clientId: str('STRAVA_CLIENT_ID'),
    clientSecret: str('STRAVA_CLIENT_SECRET'),
    webhookVerifyToken: str('STRAVA_WEBHOOK_VERIFY_TOKEN'),
    subscriptionId,
    // Optional: a room with this code is made sure to exist (room 1 takes it). Other rooms are
    // created with `npm run room -- create "Name"`. ROOM_NAME names that first room.
    inviteCode: str('INVITE_CODE'),
    roomName: str('ROOM_NAME'),
    timeZone,
    reconcileHours,
    logLevel: str('LOG_LEVEL') || 'info',
    // Web Push. Notifications are off until both keys are set (npm run vapid makes them).
    vapid: str('VAPID_PUBLIC_KEY') && str('VAPID_PRIVATE_KEY')
      ? { publicKey: str('VAPID_PUBLIC_KEY'), privateKey: str('VAPID_PRIVATE_KEY'), subject: str('VAPID_SUBJECT') || baseUrl }
      : null,
    // Tests only: push endpoints on these hosts are accepted besides the real push services.
    pushAllowedHosts: str('PUSH_ALLOWED_HOSTS').split(',').map((h) => h.trim()).filter(Boolean),
    // Only the tests and the demo change these, to point at the mock Strava server.
    stravaOAuthBase: (str('STRAVA_OAUTH_BASE') || 'https://www.strava.com/oauth').replace(/\/+$/, ''),
    stravaApiBase: (str('STRAVA_API_BASE') || 'https://www.strava.com/api/v3').replace(/\/+$/, ''),
  };
}

function intSetting(value, name) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new ConfigError(`${name} must be a whole number, got: ${value}`);
  return n;
}

function numSetting(value, fallback, name) {
  if (value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new ConfigError(`${name} must be a positive number, got: ${value}`);
  return n;
}

/** A console wrapper that respects LOG_LEVEL: silent, error, warn or info (the default). */
export function makeLog(level = 'info') {
  const rank = { silent: 0, error: 1, warn: 2, info: 3 }[level] ?? 3;
  const noop = () => {};
  return {
    error: rank >= 1 ? (m) => console.error(m) : noop,
    warn: rank >= 2 ? (m) => console.warn(m) : noop,
    info: rank >= 3 ? (m) => console.log(m) : noop,
  };
}
