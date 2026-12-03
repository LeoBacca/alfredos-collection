/**
 * Service Worker for Alfredo's Collection — Yu-Gi-Oh! Vault PWA.
 * - Network-First with Cache fallback for static app shell & /api/ygopro/*
 * - Cache-First for /api/img/* and /icons/*
 * - Network-only (skip cache) for /api/collection, /api/health, and non-GET requests
 */

const CACHE_VERSION = 'v1';
const SHELL_CACHE = `ygo-vault-shell-${CACHE_VERSION}`;
const API_CACHE = `ygo-vault-api-${CACHE_VERSION}`;
const IMG_CACHE = `ygo-vault-img-${CACHE_VERSION}`;
const ACTIVE_CACHES = new Set([SHELL_CACHE, API_CACHE, IMG_CACHE]);

const SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/css/styles.css',
  '/js/contracts.js',
  '/js/store.js',
  '/js/api.js',
  '/js/app.js',
  '/js/views/expansions-view.js',
  '/js/views/collection-view.js',
  '/js/views/search-view.js',
  '/js/views/scanner-view.js',
  '/js/components/card-modal.js',
  '/icons/icon-180.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/favicon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then(async (cache) => {
      // Pre-cache best-effort individually so a missing optional asset never aborts SW install
      await Promise.allSettled(
        SHELL_ASSETS.map(async (url) => {
          try {
            const res = await fetch(url, { cache: 'no-cache' });
            if (res && res.ok) {
              await cache.put(url, res);
            }
          } catch {
            // Ignore offline or not-yet-present files during install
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
      const indexResp = (await shell.match('/index.html')) || (await shell.match('/'));
      if (indexResp) return indexResp;
    }
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Never intercept non-GET methods (PUT/POST /api/collection, etc.)
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // Only handle same-origin requests
  if (url.origin !== self.location.origin) return;

  // Never cache live collection state or health checks
  if (url.pathname.startsWith('/api/collection') || url.pathname === '/api/health') {
    return;
  }

  // Cache-First for card images proxy & app icons
  if (url.pathname.startsWith('/api/img/') || url.pathname.startsWith('/icons/')) {
    event.respondWith(cacheFirst(request, IMG_CACHE));
    return;
  }

  // Network-First with cache fallback for YGOPRODeck API proxy
  if (url.pathname.startsWith('/api/ygopro/')) {
    event.respondWith(networkFirst(request, API_CACHE));
    return;
  }

  // Navigation requests -> Network-First with SPA /index.html fallback
  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request, SHELL_CACHE, { fallbackToIndex: true }));
    return;
  }

  // Static app shell assets (/, /css/*, /js/*, /manifest.webmanifest) -> Network-First
  event.respondWith(networkFirst(request, SHELL_CACHE));
});
