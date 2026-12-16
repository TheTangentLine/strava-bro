// Web Push: the message format (RFC 8030), VAPID sign-in to the push service (RFC 8292),
// and payload encryption (RFC 8291, aes128gcm). Only Web Crypto, so it runs on Workers
// and in Node. iPhones get these as notifications from the Home Screen app (iOS 16.4+).

const enc = new TextEncoder();
const MAX_PUSHES_PER_INVOCATION = 20; // keeps a burst well inside the 50-subrequest budget
const MAX_DEVICES_PER_ATHLETE = 5;

export const b64url = {
  encode(bytes) {
    let s = '';
    for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  decode(str) {
    const s = atob(String(str).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  },
};

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

async function hkdf(salt, ikm, info, length) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** Encrypts `plaintext` (bytes) for one device, as an aes128gcm body (RFC 8291). */
export async function encryptPayload(plaintext, p256dh, auth) {
  const uaPublic = b64url.decode(p256dh);
  const authSecret = b64url.decode(auth);
  const ecdh = { name: 'ECDH', namedCurve: 'P-256' };
  const asKeys = await crypto.subtle.generateKey(ecdh, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, ecdh, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // One record: the payload, then the 0x02 "last record" delimiter.
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce }, key, concat(plaintext, new Uint8Array([2]))));

  const header = new Uint8Array(21 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096); // record size
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concat(header, ciphertext);
}

/** The Authorization header that proves to the push service that this server sent it (VAPID). */
export async function vapidAuthorization(endpoint, { publicKey, privateKey, subject }, signingKey = null) {
  const key = signingKey ?? await importVapidKey(publicKey, privateKey);
  const part = (obj) => b64url.encode(enc.encode(JSON.stringify(obj)));
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: subject,
  })}`;
  // Web Crypto's ECDSA signature is r || s, which is what JWS (ES256) wants.
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned));
  return `vapid t=${unsigned}.${b64url.encode(sig)}, k=${publicKey}`;
}

export function importVapidKey(publicKey, privateKey) {
  const pub = b64url.decode(publicKey);
  return crypto.subtle.importKey('jwk', {
    kty: 'EC', crv: 'P-256', d: privateKey,
    x: b64url.encode(pub.slice(1, 33)), y: b64url.encode(pub.slice(33, 65)), ext: true,
  }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

/** Push services browsers use. Subscriptions to anything else are refused (no SSRF). */
const PUSH_HOSTS = [
  /(^|\.)push\.apple\.com$/,
  /^fcm\.googleapis\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

/** Checks a subscription from the browser. Returns { endpoint, p256dh, auth } or null. */
export function cleanSubscription(body, extraHosts = []) {
  const { endpoint, keys } = body ?? {};
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return null;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  const known = url.protocol === 'https:' && PUSH_HOSTS.some((re) => re.test(url.hostname));
  if (!known && !extraHosts.includes(url.host)) return null;
  const { p256dh, auth } = keys ?? {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  try {
    const pub = b64url.decode(p256dh);
    if (pub.length !== 65 || pub[0] !== 4 || b64url.decode(auth).length !== 16) return null;
  } catch {
    return null;
  }
  return { endpoint, p256dh, auth };
}

export function createPush({ config, db, log = console }) {
  const enabled = Boolean(config.vapid);
  let signingKey = null;
  let sent = 0;

  async function sendOne(sub, message, { ttl = 24 * 60 * 60, urgency = 'normal', topic } = {}) {
    signingKey ??= await importVapidKey(config.vapid.publicKey, config.vapid.privateKey);
    const body = await encryptPayload(enc.encode(JSON.stringify(message)), sub.p256dh, sub.auth);
    db.budget.used++;
    const res = await fetch(sub.endpoint, {
      method: 'POST',
      headers: {
        Authorization: await vapidAuthorization(sub.endpoint, config.vapid, signingKey),
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttl),
        Urgency: urgency,
        ...(topic ? { Topic: topic } : {}),
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    return res.status;
  }

  /**
   * Sends to every device of each athlete. `message` is an object, or a function of the
   * athlete id that returns one (or null to skip them). Returns the ids that got at least one.
   */
  async function notify(athleteIds, message, options = {}) {
    if (!enabled || !athleteIds.length) return [];
    const subs = await db.all(
      `SELECT * FROM push_subscriptions WHERE athlete_id IN (${athleteIds.map(() => '?').join(', ')})`,
      ...athleteIds);
    const gone = [];
    const reached = new Set();
    await Promise.all(subs.map(async (sub) => {
      const msg = typeof message === 'function' ? message(sub.athlete_id) : message;
      if (!msg) return;
      if (sent >= MAX_PUSHES_PER_INVOCATION) return;
      sent++;
      try {
        const status = await sendOne(sub, msg, options);
        if (status === 404 || status === 410) gone.push(sub.endpoint); // the device unsubscribed
        else if (status >= 200 && status < 300) reached.add(sub.athlete_id);
        else log.warn(`Push service answered ${status}`);
      } catch (err) {
        log.warn(`Push failed: ${err.message}`);
      }
    }));
    if (gone.length) {
      await db.run(`DELETE FROM push_subscriptions WHERE endpoint IN (${gone.map(() => '?').join(', ')})`, ...gone);
    }
    return [...reached];
  }

  async function subscribe(athleteId, sub) {
    await db.batch([
      // The same device may have belonged to someone else who signed out: it moves to this athlete.
      db.stmt(`INSERT INTO push_subscriptions (endpoint, athlete_id, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(endpoint) DO UPDATE SET athlete_id = excluded.athlete_id,
                 p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`,
        sub.endpoint, athleteId, sub.p256dh, sub.auth, Date.now()),
      db.stmt(`DELETE FROM push_subscriptions WHERE athlete_id = ? AND endpoint NOT IN (
                 SELECT endpoint FROM push_subscriptions WHERE athlete_id = ? ORDER BY created_at DESC LIMIT ?)`,
        athleteId, athleteId, MAX_DEVICES_PER_ATHLETE),
    ]);
  }

  async function unsubscribe(athleteId, endpoint) {
    await db.run('DELETE FROM push_subscriptions WHERE athlete_id = ? AND endpoint = ?', athleteId, String(endpoint ?? ''));
  }

  async function devices(athleteId) {
    return (await db.one('SELECT COUNT(*) AS n FROM push_subscriptions WHERE athlete_id = ?', athleteId)).n;
  }

  return { enabled, publicKey: config.vapid?.publicKey ?? null, notify, subscribe, unsubscribe, devices };
}
