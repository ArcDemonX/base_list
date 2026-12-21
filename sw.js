// Network-first service worker: always serves the latest version when online,
// falls back to the cached copy when offline (or when the network is very slow).
// It caches only this site's own files. GitHub API requests are cross-origin and carry a token,
// so they are never intercepted or cached here (no list data or tokens ever land in this cache).
const CACHE = 'base-list-v20';
const ASSETS = ['./', './index.html', './style.css', './ops.js', './sync.js', './fonts/heebo-hebrew-wght-normal.woff2', './fonts/heebo-latin-wght-normal.woff2', './app.js', './manifest.webmanifest', './icon.svg', './icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)));
  self.skipWaiting();
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return;   // GitHub API: straight to network
  if (req.headers.has('Authorization')) return;
  e.respondWith((async () => {
    const cached = await caches.match(req, { ignoreSearch: true });
    const network = fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    });
    if (!cached) return network;
    // weak reception on base: don't wait more than 3s if we have a cached copy
    const timeout = new Promise(resolve => setTimeout(() => resolve(cached), 3000));
    return Promise.race([network.catch(() => cached), timeout]);
  })());
});
