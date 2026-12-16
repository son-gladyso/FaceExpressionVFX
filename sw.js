/* ═══════════════════════════════════════════════════════════════
 *  sw.js  –  Service Worker for PWA Offline Support
 *  Strategy: Cache-first for static assets, network-first for CDN
 * ═══════════════════════════════════════════════════════════════ */
'use strict';

// CacheStorage is shared across the entire origin, including sibling apps.
var CACHE_PREFIX = 'facevfx:' + encodeURIComponent(self.registration.scope) + ':';
var CACHE_NAME = CACHE_PREFIX + 'v3.11.1';

/* Static assets to pre-cache on install */
var PRECACHE_URLS = [
  './',
  './index.html',
  './styles.css',
  './face-config.js',
  './face-i18n.js',
  './face-policies.js',
  './face-helpers.js',
  './face-au-detector.js',
  './face-quality.js',
  './face-temporal.js',
  './face-observables.js',
  './face-model-adapter.js',
  './face-detector.js',
  './face-export.js',
  './face-history.js',
  './script.js',
  './manifest.json',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

/* CDN resources (network-first, cached as fallback) */
var CDN_HOSTS = [
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
];

/* ── Install: pre-cache local assets ── */
self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(PRECACHE_URLS);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

/* ── Activate: clean old caches ── */
self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(
        names
          .filter(function (n) { return n.startsWith(CACHE_PREFIX) && n !== CACHE_NAME; })
          .map(function (n) { return caches.delete(n); })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

var STATIC_URLS = new Set(PRECACHE_URLS.map(function (path) {
  return new URL(path, self.registration.scope).href;
}));

async function cached(request) {
  try {
    var cache = await caches.open(CACHE_NAME);
    return await cache.match(request);
  } catch {
    return undefined;
  }
}

async function networkFirst(request) {
  var response;
  try {
    response = await fetch(request);
  } catch (err) {
    var fallback = await cached(request);
    if (fallback) return fallback;
    throw err;
  }
  if (response.status === 200 || response.type === 'opaque') {
    try {
      var cache = await caches.open(CACHE_NAME);
      await cache.put(request, response.clone());
    } catch {
      // Storage can be unavailable or full. The network response is still usable.
    }
  }
  return response;
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  if (request.method !== 'GET') return;
  var url = new URL(request.url);
  if (url.protocol === 'https:' && CDN_HOSTS.includes(url.hostname)) {
    event.respondWith(networkFirst(request));
  } else if (STATIC_URLS.has(url.href)) {
    event.respondWith(cached(request).then(function (hit) {
      return hit || fetch(request);
    }));
  }
});
