/*
 * Offline shell for the EPD console.
 *
 * Two version constants MUST be bumped together on every deploy:
 *  - ASSET_VERSION: query string appended to page scripts/styles; it has to
 *    match the ?v= values used by index.html / dfu.html / 404.html. Precaching
 *    the very same URLs means the browser can reuse the page's HTTP cache
 *    entries for the install (no first-visit double download).
 *  - CACHE_VERSION: cache namespace. The activate handler removes older caches
 *    with the same prefix, so bump it whenever the worker logic changes too.
 *
 * Install is resilient: only CORE_PRECACHE is mandatory (atomic addAll). Every
 * other asset is precached on a best-effort basis so one transient 404 or
 * deployment mismatch cannot disable offline support for the whole app.
 *
 * The resource/todo/calendar workspaces lazy-load their scripts on first use;
 * they are intentionally NOT precached. The network-first fetch strategy caches
 * them at runtime, so they are available offline after one online visit.
 *
 * Updates intentionally wait: install no longer calls skipWaiting(), so a new
 * worker stays in `registration.waiting` until the page shows an update banner
 * and the user accepts it (postMessage {type:'SKIP_WAITING'}).
 */
'use strict';

const ASSET_VERSION = '20261222a';
const asset = path => path + '?v=' + ASSET_VERSION;

const CACHE_PREFIX = 'epd-console-';
const CACHE_VERSION = '20261222-1';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// Mandatory shell: if any of these is missing the install must fail so the
// browser retries on the next visit instead of activating a broken shell.
const CORE_PRECACHE = [
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  asset('./css/main.css'),
  asset('./js/main.js'),
  asset('./js/china_holidays.js'),
  asset('./js/china_holiday_ui.js'),
  asset('./js/calendar_sync.js'),
  asset('./js/console_ui.js'),
  asset('./js/first_use.js'),
];

// Best-effort assets: failures are logged (console.warn) but never block the
// install. The page URLs are precached with the same ?v= query string as the
// page uses, so install hits the HTTP cache and offline visits hit exactly.
// Lazy workspace scripts (resource_archive, ui_preview, font_*, resource_* …)
// are not listed here on purpose: the runtime network-first cache fills them on
// first online use. legacy/* is likewise filled lazily for old-firmware users.
const OPTIONAL_PRECACHE = [
  './404.html',
  './dfu.html',
  asset('./js/dfu.js'),
  asset('./js/dfu_page.js'),
  './favicon.png',
  asset('./js/dithering.js'),
  asset('./js/paint.js'),
  asset('./js/paint_schedule.js'),
  asset('./js/crop.js'),
  asset('./js/rle.js'),
  asset('./js/ble_transfer.js'),
  asset('./js/calendar_annotations.js'),
  asset('./js/resource_store.js'),
  asset('./js/ui_tools/ui_data.js'),
  asset('./js/ui_tools/ui_model.js'),
  asset('./js/resource_builder.js'),
  asset('./js/todo_sync.js'),
  asset('./js/todo_calendar.js'),
  asset('./js/site_statistics.js'),
];

const PRECACHE = CORE_PRECACHE.concat(OPTIONAL_PRECACHE);

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Mandatory shell first: keep this atomic so a broken deployment fails the
    // install (and retries later) instead of going offline with a partial shell.
    await cache.addAll(CORE_PRECACHE);
    // Optional assets are best effort: log the failures and keep the install.
    const results = await Promise.allSettled(OPTIONAL_PRECACHE.map(url => cache.add(url)));
    results.forEach((result, index) => {
      if (result.status === 'rejected')
        console.warn('[sw] precache failed', OPTIONAL_PRECACHE[index], result.reason);
    });
    // Do NOT call skipWaiting() here: the page owns the update prompt. A new
    // worker stays in `registration.waiting` and is activated after the page
    // posts {type:'SKIP_WAITING'} (handled below).
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
      .map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') self.skipWaiting();
});

// Cache writes are attached to event.waitUntil so the browser keeps the worker
// alive until the write finishes, while the network response is returned
// immediately (the write is not awaited on the response path).
function cachePut(event, cache, request, response) {
  event.waitUntil(cache.put(request, response.clone()).catch(() => {}));
}

async function matchCached(cache, path) {
  const exact = await cache.match(path);
  if (exact) return exact;
  return cache.match(path, { ignoreSearch: true });
}

// Offline navigation routing (only used when the network fetch failed):
//   1. exact cache.match(request) is handled by the caller;
//   2. legacy URLs try the runtime-cached old-firmware shell;
//   3. application pages map to their cached HTML (root directory form,
//      index.html or dfu.html);
//   4. anything else returns the cached 404 page with a real 404 status;
//   5. null lets the caller rethrow the original network error.
async function navigationFallback(cache, request) {
  const url = new URL(request.url);
  const path = url.pathname;
  const scopePath = new URL(self.registration.scope).pathname;

  if (path.includes('/legacy/')) {
    const legacy = await matchCached(cache, './legacy/index.html');
    if (legacy) return legacy;
  }

  const relative = path.startsWith(scopePath) ? path.slice(scopePath.length) : null;
  const appPage = relative === '' || relative === 'index.html' ? './index.html'
    : relative === 'dfu.html' ? './dfu.html' : null;
  if (appPage) {
    const page = await matchCached(cache, appPage);
    if (page) return page;
  }

  const notFound = await matchCached(cache, './404.html');
  if (notFound) {
    // The 404 page can be served at an arbitrary URL depth; rewrite its
    // relative asset/back links to the SW scope so it stays styled and its
    // "back to console" link works from any path (including sub-path deploys).
    const scope = self.registration.scope;
    const html = (await notFound.text()).replace(
      /(href|src)="((?!#|https?:|data:|\/|mailto:)[^"]+)"/g,
      (match, attribute, value) => `${attribute}="${scope}${value.replace(/^\.\//, '')}"`);
    return new Response(html, {
      status: 404,
      statusText: 'Not Found',
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
  return null;
}

async function networkFirst(event, request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.ok) cachePut(event, cache, request, response);
    return response;
  } catch (error) {
    // Prefer an exact cache hit, so the versioned page URLs and the precache
    // entries line up without query fallbacks.
    const cached = await cache.match(request);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const fallback = await navigationFallback(cache, request);
      if (fallback) return fallback;
      throw error;
    }
    // Query-string fallback: an older installed version can still serve the
    // asset offline even if its ?v= value changed.
    const cachedIgnoringSearch = await cache.match(request, { ignoreSearch: true });
    if (cachedIgnoringSearch) return cachedIgnoringSearch;
    throw error;
  }
}

async function staleWhileRevalidate(event, request) {
  const cache = await caches.open(CACHE_NAME);
  const network = fetch(request).then(response => {
    if (response && response.ok) cachePut(event, cache, request, response);
    return response;
  }).catch(() => null);
  const cached = await cache.match(request);
  if (cached) {
    // Revalidation keeps running in the background; the cached response is
    // returned without waiting for it.
    event.waitUntil(network);
    return cached;
  }
  const response = await network;
  if (response) return response;
  return new Response('离线且没有缓存该资源。', {
    status: 503,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  if (request.headers && request.headers.has('range')) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(event, request));
    return;
  }
  // Cache-busting query strings (main.css?v=..., main.js?v=...) should try the
  // network first so a new deployment is not masked by an older cache entry.
  if (url.search) {
    event.respondWith(networkFirst(event, request));
    return;
  }
  event.respondWith(staleWhileRevalidate(event, request));
});
