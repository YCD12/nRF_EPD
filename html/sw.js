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
 * full offline downloads additionally include those scripts and font files.
 *
 * Updates intentionally wait: install no longer calls skipWaiting(), so a new
 * worker stays in `registration.waiting` until the page shows an update banner
 * and the user accepts it (postMessage {type:'SKIP_WAITING'}).
 */
'use strict';

const ASSET_VERSION = '20261227c';
const asset = path => path + '?v=' + ASSET_VERSION;

const CACHE_PREFIX = 'epd-console-';
const CACHE_VERSION = '20261227-3';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// Mandatory shell: if any of these is missing the install must fail so the
// browser retries on the next visit instead of activating a broken shell.
const CORE_PRECACHE = [
  './index.html',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  asset('./css/main.css'),
  asset('./js/clock_drift.js'),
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
  asset('./js/todo_planner.js'),
  asset('./js/todo_calendar.js'),
  asset('./js/site_statistics.js'),
];

const PRECACHE = CORE_PRECACHE.concat(OPTIONAL_PRECACHE);

// Fixed same-origin list. The page can request a check or repair, never
// specify arbitrary URLs. Keep lazy scripts aligned with lazyScriptManifest.
const OFFLINE_FILES = PRECACHE.concat([
  'resource_archive', 'ui_tools/ui_preview', 'ui_tools/resource_defaults',
  'ui_tools/default_fonts', 'ui_tools/font_store_tool', 'ui_tools/resource_pack',
  'font_builder', 'lite_todo_font', 'ui_tools/font_sources', 'ui_tools/resource_project',
  'ui_tools/resource_draft', 'font_sync', 'china_holiday_sync', 'resource_installer', 'resource_editor',
].map(name => asset('./js/' + name + '.js')), [
  './resources/fonts/u8g2_font_wqy9_t_lunar.bin',
  './resources/fonts/u8g2_font_wqy12_t_lunar.bin',
  './resources/fonts/u8g2_font_helvB18_tn.bin',
  './resources/default-project.json',
  './legacy/index.html', './legacy/dfu.html', './legacy/favicon.png',
  './legacy/css/main.css?v=20260310b', './legacy/js/dithering.js?v=20260310c',
  './legacy/js/paint.js?v=20260310c', './legacy/js/crop.js?v=20260310c',
  './legacy/js/ble_transfer.js?v=20261026a', './legacy/js/main.js?v=20261026b',
]);
const FULL_MARKER = './.offline-enabled';

// The matching test verifies these lengths against the shipped font files.
const FONT_BYTES = {
  'u8g2_font_wqy9_t_lunar.bin': 4315,
  'u8g2_font_wqy12_t_lunar.bin': 4830,
  'u8g2_font_helvB18_tn.bin': 389,
};

function validAssetType(path, response) {
  const type = response.headers.get('content-type') || '';
  if (path.endsWith('.js')) return /javascript|ecmascript/i.test(type);
  if (path.endsWith('.css')) return /text\/css/i.test(type);
  return !/text\/html/i.test(type);
}

async function validSize(url, response) {
  if (!response?.ok || response.redirected) return 0;
  const body = await response.arrayBuffer();
  if (!body.byteLength) return 0;
  const path = url.split('?')[0];
  if (path.endsWith('.html')) {
    const text = new TextDecoder().decode(body);
    if (!text.includes('</html>')) return 0;
    if (!path.includes('/legacy/')) {
      if (!text.includes('css/main.css?v=' + ASSET_VERSION + '"')) return 0;
      if (path === './index.html' && !text.includes('id="deviceConnection"')) return 0;
      if (path === './dfu.html' && !text.includes('id="dfuStatus"')) return 0;
      if (path === './404.html' && !text.includes('EPD CONTROL / 404')) return 0;
    }
  } else {
    if (!validAssetType(path, response) || /^\s*</.test(new TextDecoder().decode(body.slice(0, 64)))) return 0;
    if (path.endsWith('.bin') && body.byteLength !== FONT_BYTES[path.split('/').pop()]) return 0;
    if (path.endsWith('.json') || path.endsWith('.webmanifest')) {
      try { JSON.parse(new TextDecoder().decode(body)); } catch (_) { return 0; }
    }
  }
  return body.byteLength;
}

async function checkOffline(cache, repair, report = () => {}) {
  const missing = [];
  let bytes = 0, checked = 0;
  async function inspect(url) {
    try {
      let size = await validSize(url, await cache.match(url));
      if (!size && repair) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        try {
          const response = await fetch(url, { cache: 'reload', signal: controller.signal });
          if (await validSize(url, response.clone())) {
            await cache.put(url, response);
            size = await validSize(url, await cache.match(url));
          }
        } finally { clearTimeout(timer); }
      }
      if (size) bytes += size;
      else missing.push(url);
    } catch (_) { missing.push(url); }
    report({ checked: ++checked, total: OFFLINE_FILES.length });
  }
  for (let i = 0; i < OFFLINE_FILES.length; i += 5)
    await Promise.all(OFFLINE_FILES.slice(i, i + 5).map(inspect));
  if (repair && !missing.length) await cache.put(FULL_MARKER, new Response('1'));
  return { version: ASSET_VERSION, bytes, total: OFFLINE_FILES.length, missing, saved: !!await cache.match(FULL_MARKER) };
}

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
    // Carry forward an explicit offline download when installing an update.
    // Never replace a working offline package with an incomplete update.
    const previous = (await caches.keys()).filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME);
    for (const key of previous) {
      if (await (await caches.open(key)).match(FULL_MARKER)) {
        const result = await checkOffline(cache, true);
        if (result.missing.length) throw new Error('离线包更新不完整，保留原版本');
        break;
      }
    }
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
  if (event.data?.type !== 'OFFLINE_PACKAGE' || !event.ports[0]) return;
  const reply = data => event.ports[0].postMessage(data);
  event.waitUntil((async () => {
    if (event.data.version !== ASSET_VERSION) return reply({ error: '页面与离线版本不同，请先更新并刷新页面。' });
    try {
      const result = await checkOffline(await caches.open(CACHE_NAME), event.data.repair === true, reply);
      reply(result);
    } catch (_) { reply({ error: '无法读写缓存，请检查浏览器存储权限和可用空间。' }); }
  })());
});

// Cache writes are attached to event.waitUntil so the browser keeps the worker
// alive until the write finishes, while the network response is returned
// immediately (the write is not awaited on the response path).
function cachePut(event, cache, request, response) {
  const copy = response.clone();
  event.waitUntil((async () => {
    // A new page may arrive before its worker activates. Keep the installed
    // offline entry points paired with their cached scripts during that gap.
    const url = new URL(request.url);
    const scope = new URL(self.registration.scope).pathname;
    const path = url.pathname.slice(scope.length);
    if (request.mode === 'navigate' && url.pathname.startsWith(scope) &&
        ['', 'index.html', 'dfu.html'].includes(path)) {
      if (!await validSize('./' + (path || 'index.html'), copy.clone())) return;
    } else if (url.pathname.startsWith(scope) && OFFLINE_FILES.includes('./' + path + url.search) &&
        !await validSize('./' + path, copy.clone())) return;
    await cache.put(request, copy);
  })().catch(() => {}));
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
    const url = new URL(request.url);
    const scope = new URL(self.registration.scope).pathname;
    const entry = './' + url.pathname.slice(scope.length) + url.search;
    // Some hosts serve a 200 HTML fallback instead of the missing script.
    // Only substitute the exact version from this worker's own package.
    if (request.mode !== 'navigate' && url.pathname.startsWith(scope) && OFFLINE_FILES.includes(entry) &&
        (!response.ok || response.redirected || !validAssetType(url.pathname, response))) {
      const saved = await cache.match(request);
      if (saved && await validSize(entry, saved.clone())) return saved;
      return response;
    }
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
