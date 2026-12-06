/**
 * Service Worker for Alfredo's Collection — Yu-Gi-Oh! Vault PWA.
 * Works both at root (/) and on GitHub Pages subpaths (/<repo>/).
 */

const CACHE_VERSION = 'v5';
const SHELL_CACHE = `ygo-vault-shell-${CACHE_VERSION}`;
const API_CACHE = `ygo-vault-api-${CACHE_VERSION}`;
const IMG_CACHE = `ygo-vault-img-${CACHE_VERSION}`;
const ACTIVE_CACHES = new Set([SHELL_CACHE, API_CACHE, IMG_CACHE]);

const SHELL_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './css/styles.css',
  './js/contracts.js',
  './js/cloud-config.js',
  './js/store.js',
  './js/sync-cloud.js',
  './js/api.js',
  './js/app.js',
  './js/views/expansions-view.js',
  './js/views/collection-view.js',
  './js/views/search-view.js',
  './js/views/scanner-view.js',
  './js/components/card-modal.js',
  './js/components/onboarding-modal.js',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/favicon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      await Promise.allSettled(
        SHELL_ASSETS.map(async (relUrl) => {
          try {
            const absUrl = new URL(relUrl, self.registration.scope).href;
            const res = await fetch(absUrl, { cache: 'no-cache' });
            if (res && res.ok) {
              await cache.put(absUrl, res);
            }
          } catch {
            // Ignore offline files during install
          }
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => !ACTIVE_CACHES.has(key))
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const cached = await cache.match(request);
  if (cached) return cached;

  try {
    const response = await fetch(request);
    if (response && response.ok) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    if (cached) return cached;
    throw err;
  }
}

async function networkFirst(request, cacheName, { fallbackToIndex = false } = {}) {
  const cache = await caches.open(cacheName);
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      cache.put(request, response.clone()).catch(() => {});
    }
    return response;
  } catch (err) {
    const cached = await cache.match(request);
    if (cached) return cached;
    if (fallbackToIndex) {
      const shell = await caches.open(SHELL_CACHE);
      const indexUrl = new URL('./index.html', self.registration.scope).href;
      const rootUrl = new URL('./', self.registration.scope).href;
      const indexResp = (await shell.match(indexUrl)) || (await shell.match(rootUrl));
      if (indexResp) return indexResp;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Cache public YGOPRODeck API responses when running on GitHub Pages so offline browsing works!
  if (url.hostname === 'db.ygoprodeck.com') {
    event.respondWith(networkFirst(request, API_CACHE));
    return;
  }

  if (url.origin !== self.location.origin) return;

  if (url.pathname.includes('/api/collection') || url.pathname.endsWith('/api/health')) {
    return;
  }

  if (url.pathname.includes('/api/img/') || url.pathname.includes('/icons/')) {
    event.respondWith(cacheFirst(request, IMG_CACHE));
    return;
  }

  if (url.pathname.includes('/api/ygopro/')) {
    event.respondWith(networkFirst(request, API_CACHE));
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, SHELL_CACHE, { fallbackToIndex: true }));
    return;
  }

  event.respondWith(networkFirst(request, SHELL_CACHE));
});
