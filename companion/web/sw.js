// Cache the shell only. Never persist relay requests, drafts, photos or replies.
const cacheName = 'crewlink-companion-v1';
const files = ['/', '/app.mjs', '/protocol.mjs', '/styles.css', '/icon.png', '/icon.svg', '/manifest.webmanifest'];
self.addEventListener('install', e => e.waitUntil(caches.open(cacheName).then(cache => cache.addAll(files))));
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method === 'GET' && url.origin === self.location.origin && files.includes(url.pathname) && !url.search) {
    e.respondWith(fetch(e.request).catch(() => caches.match(e.request)));
  }
});
