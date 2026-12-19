// Service worker: caches the app shell for a fast start and an offline fallback.
// It never caches API data. Bump CACHE on every deploy that changes public/.
const CACHE = 'leaderboard-v27';
const SHELL = ['/', '/app.js', '/format.js', '/scene.js', '/awards.js', '/award-list.js', '/vendor/three.js', '/styles.css', '/manifest.webmanifest',
               '/icons/icon-192.png', '/icons/apple-touch-icon.png',
               '/brand/btn_strava_connect_with_orange.svg', '/brand/api_logo_pwrdBy_strava_horiz_white.svg'];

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

// ---------- Notifications ----------

// The server sends { title, body, tag, url }, encrypted for this device.
self.addEventListener('push', (e) => {
  let msg = {};
  try { msg = e.data ? e.data.json() : {}; } catch { msg = { body: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(msg.title || 'Weekly Leaderboard', {
    body: msg.body || '',
    tag: msg.tag, // a newer one with the same tag replaces the old one
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { url: msg.url || '/' },
  }));
});

// Tapping a notification opens the app (or brings it to the front) and reloads the board.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const client = open.find((c) => new URL(c.url).origin === self.location.origin);
    if (client) {
      await client.focus();
      client.postMessage({ type: 'refresh' });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
