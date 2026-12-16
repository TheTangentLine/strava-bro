-- State the Node version kept in memory. On Workers every request can run in a
-- different isolate, so it lives in D1. See docs/11-cloudflare-workers.md.

-- Lease for refreshing a Strava token (epoch ms), so two invocations don't refresh at once.
ALTER TABLE athletes ADD COLUMN refresh_lock_until INTEGER;

-- Wrong invite codes, for the 20-per-hour lockout on /auth/start.
CREATE TABLE IF NOT EXISTS invite_failures (
  at INTEGER NOT NULL           -- epoch ms
);
CREATE INDEX IF NOT EXISTS invite_failures_at ON invite_failures(at);

-- Small key-value state shared by all invocations (for example strava_blocked_until).
CREATE TABLE IF NOT EXISTS app_state (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
);
