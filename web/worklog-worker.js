const prefix = 'team-worklog-browser-offline-';
const cacheName = prefix + '__WORKLOG_VERSION__';
const offlinePage = '/browser-offline/';
const assets = [offlinePage, offlinePage + 'offline.css', offlinePage + 'offline.js', '/worklog-browser.js'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(assets)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith(prefix) && key !== cacheName)
    .map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (request.mode === 'navigate' && url.pathname === '/') {
    event.respondWith(fetch(request).catch(() => Response.redirect(self.location.origin + offlinePage, 302)));
  } else if (assets.includes(url.pathname) && !url.search) {
    event.respondWith(caches.open(cacheName).then(async cache => await cache.match(request) ?? fetch(request)));
  }
});
