'use strict';
// Static guard for the PWA asset scheme: eager page assets share one ?v= version,
// sw.js precaches exactly those URLs (plus the shell), the resource-workspace
// scripts are lazy-loaded and runtime-cached instead of precached, and the page
// wires the update prompt.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const HTML = read('html/index.html');
const DFU = read('html/dfu.html');
const SW = read('html/sw.js');
const CONSOLE_UI = read('html/js/console_ui.js');

const EAGER_COUNT = 22;
const LAZY_COUNT = 15;
const PRECACHE_TOTAL = 32;
const CORE_COUNT = 12;
const OPTIONAL_COUNT = 20;

function loadServiceWorker() {
  const cache = {
    add: async () => { },
    addAll: async () => { },
    put: async () => { },
    match: async () => null,
    keys: async () => [],
  };
  const ctx = {
    self: {
      addEventListener() { },
      skipWaiting() { },
      clients: { claim: async () => { } },
      location: { origin: 'https://example.test', href: 'https://example.test/sw.js', protocol: 'https:' },
    },
    caches: {
      open: async () => cache,
      keys: async () => [],
      delete: async () => true,
      match: async () => null,
    },
    fetch: async () => new Response(''),
    console,
    URL,
    Request,
    Response,
    Headers,
    Promise,
    setTimeout,
    clearTimeout,
  };
  vm.createContext(ctx);
  const probe = `${SW}\n;globalThis.__swProbe = { CACHE_PREFIX, CACHE_VERSION, CACHE_NAME, ASSET_VERSION, CORE_PRECACHE, OPTIONAL_PRECACHE, PRECACHE, OFFLINE_FILES, FONT_BYTES };`;
  vm.runInContext(probe, ctx, { filename: 'sw.js' });
  return ctx.__swProbe;
}

function pageAssets(source) {
  return [...source.matchAll(/(?:src|href)="((?:js|css)\/[^"]+)"/g)].map(m => m[1]);
}

function lazyManifest() {
  const match = HTML.match(/<script type="application\/json" id="lazyScriptManifest">([\s\S]*?)<\/script>/);
  assert.ok(match, 'index.html must contain the lazyScriptManifest JSON block');
  return JSON.parse(match[1]);
}

function assetPath(url) {
  return url.split('?')[0].replace(/^\.\//, '');
}

function pngSize(file) {
  const buffer = fs.readFileSync(path.join(ROOT, 'html', file));
  assert.equal(buffer.toString('ascii', 1, 4), 'PNG', `${file} is not a PNG`);
  return `${buffer.readUInt32BE(16)}x${buffer.readUInt32BE(20)}`;
}

test('eager page assets share one ?v= version; lazy scripts are declared in JSON, not loaded up front', () => {
  const eager = pageAssets(HTML);
  assert.equal(eager.filter(url => url.startsWith('js/')).length, EAGER_COUNT);
  for (const url of eager) assert.match(url, /\?v=[0-9a-z]+$/, `${url} has no ?v= version`);
  const versions = new Set(eager.map(url => url.split('?v=')[1]));
  assert.equal(versions.size, 1, `mixed asset versions: ${[...versions].join(', ')}`);
  const dfuVersions = new Set(pageAssets(DFU).map(url => url.split('?v=')[1]));
  assert.deepEqual([...dfuVersions], [...versions], 'dfu.html must share the page asset version');

  const manifest = lazyManifest();
  assert.equal(manifest.scripts.length, LAZY_COUNT);
  const eagerPaths = new Set(eager.map(assetPath));
  for (const name of ['js/china_holidays.js', 'js/china_holiday_ui.js', 'js/calendar_sync.js']) assert.ok(eagerPaths.has(name));
  assert.ok(manifest.scripts.includes('js/china_holiday_sync.js'));
  assert.ok(manifest.scripts.indexOf('js/lite_todo_font.js') > manifest.scripts.indexOf('js/font_builder.js'));
  for (const lazy of manifest.scripts) {
    assert.equal(eagerPaths.has(lazy), false, `${lazy} must not also load eagerly`);
    assert.ok(fs.existsSync(path.join(ROOT, 'html', lazy)), `lazy script missing on disk: ${lazy}`);
  }
});

test('sw.js ASSET_VERSION matches the page and CACHE_VERSION is bumped', () => {
  const sw = loadServiceWorker();
  const pageVersion = pageAssets(HTML)[0].split('?v=')[1];
  assert.equal(sw.ASSET_VERSION, pageVersion);
  assert.match(sw.CACHE_VERSION, /^20\d{6}-\d+$/);
  assert.equal(sw.CACHE_NAME, sw.CACHE_PREFIX + sw.CACHE_VERSION);
});

test('precache is the offline shell plus eager scripts, never the lazy bundle', () => {
  const sw = loadServiceWorker();
  const manifest = lazyManifest();
  assert.equal(sw.CORE_PRECACHE.length, CORE_COUNT);
  assert.ok(sw.CORE_PRECACHE.some(url => assetPath(url) === 'js/clock_drift.js'));
  assert.equal(sw.OPTIONAL_PRECACHE.length, OPTIONAL_COUNT);
  assert.equal(sw.PRECACHE.length, PRECACHE_TOTAL);
  assert.equal(new Set(sw.PRECACHE).size, sw.PRECACHE.length, 'precache has duplicates');

  const eager = new Set([...pageAssets(HTML), ...pageAssets(DFU)]);
  const eagerPaths = Array.from(eager, assetPath);
  for (const base of eagerPaths) {
    assert.ok(
      sw.PRECACHE.some(entry => assetPath(entry) === base && entry.includes('?v=')),
      `precache is missing versioned eager asset ${base}`,
    );
  }
  for (const lazy of manifest.scripts) {
    assert.equal(
      sw.PRECACHE.some(entry => assetPath(entry) === lazy),
      false,
      `lazy script ${lazy} must not be precached`,
    );
  }
  for (const entry of sw.PRECACHE) {
    if (entry.includes('?v=')) {
      assert.ok(eagerPaths.includes(assetPath(entry)), `precache has stale versioned asset ${entry}`);
    } else {
      assert.ok(fs.existsSync(path.join(ROOT, 'html', assetPath(entry))), `precache entry missing on disk: ${entry}`);
    }
  }
  assert.ok(sw.PRECACHE.includes('./404.html'), 'offline 404 page must be precached');
});

test('optional offline package covers all eager, lazy, legacy and font files exactly once', () => {
  const sw = loadServiceWorker();
  const files = new Set(sw.OFFLINE_FILES);
  assert.equal(files.size, sw.OFFLINE_FILES.length);
  for (const url of sw.PRECACHE) assert(files.has(url), url);
  for (const url of lazyManifest().scripts) assert(files.has('./' + url + '?v=' + sw.ASSET_VERSION), url);
  for (const url of pageAssets(read('html/legacy/index.html'))) assert(files.has('./legacy/' + url), url);
  for (const file of fs.readdirSync(path.join(ROOT, 'html/resources/fonts'))) {
    assert(files.has('./resources/fonts/' + file), file);
    assert.equal(sw.FONT_BYTES[file], fs.statSync(path.join(ROOT, 'html/resources/fonts', file)).size, file);
  }
  for (const url of files) {
    assert(url.startsWith('./') && !url.includes('..'), url);
    assert(fs.statSync(path.join(ROOT, 'html', assetPath(url))).size > 0, url);
  }
});

test('install no longer auto-skipWaiting so the page can offer an update prompt', () => {
  const start = SW.indexOf("addEventListener('install'");
  const end = SW.indexOf("addEventListener('activate'");
  assert.ok(start >= 0 && end > start, 'install/activate handlers not found');
  const installCode = SW.slice(start, end)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/skipWaiting\s*\(/.test(installCode), false, 'install must not call skipWaiting');
  assert.match(SW, /SKIP_WAITING[\s\S]{0,120}self\.skipWaiting\(\)/, 'SKIP_WAITING message handler must remain');
  assert.match(SW, /clients\.claim\(\)/, 'activate must claim clients');
  assert.match(SW, /404\.html/, 'navigation fallback must know the offline 404 page');
});

test('page wires the update banner and the lazy workspace loader', () => {
  assert.equal(/navigator\.serviceWorker\.register/.test(HTML), false, 'index.html must not register the SW inline');
  assert.match(CONSOLE_UI, /serviceWorker\.register\('sw\.js'/);
  for (const marker of ['updatefound', 'SKIP_WAITING', 'controllerchange']) assert.ok(CONSOLE_UI.includes(marker), marker);
  for (const id of ['swUpdateBanner', 'swUpdateReload', 'swUpdateDismiss']) {
    assert.ok(HTML.includes(`id="${id}"`), `missing #${id} markup`);
    assert.ok(CONSOLE_UI.includes(`'${id}'`), `console_ui.js does not use #${id}`);
  }
  assert.match(CONSOLE_UI, /lazyScriptManifest/);
  assert.match(CONSOLE_UI, /ensureLazyWorkspaceBundle/);
  assert.match(CONSOLE_UI, /rebindResourceInstaller/);
  assert.match(HTML, /id="lazyScriptManifest"/);
});

test('local files skip the manifest while served pages link it once', () => {
  for (const page of [HTML, DFU]) {
    assert.doesNotMatch(page, /<link[^>]*rel="manifest"/);
    const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .find(match => match[1].includes('manifest.webmanifest'))[1];
    for (const protocol of ['file:', 'http:', 'https:']) {
      const links = [];
      vm.runInNewContext(script, { location: { protocol }, document: {
        createElement(tag) { return { tag }; },
        head: { appendChild(link) { links.push(link); } },
      } });
      assert.deepEqual(links, protocol === 'file:' ? [] :
        [{ tag: 'link', rel: 'manifest', href: 'manifest.webmanifest' }]);
    }
  }
});

test('manifest stays installable with id and real screenshot sizes', () => {
  const manifest = JSON.parse(read('html/manifest.webmanifest'));
  assert.equal(manifest.id, './');
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.scope, './');
  for (const icon of manifest.icons) {
    assert.ok(fs.existsSync(path.join(ROOT, 'html', icon.src)), `manifest icon missing: ${icon.src}`);
  }
  assert.ok(Array.isArray(manifest.screenshots) && manifest.screenshots.length >= 2, 'manifest needs screenshots');
  const factors = new Set();
  for (const shot of manifest.screenshots) {
    assert.ok(fs.existsSync(path.join(ROOT, 'html', shot.src)), `screenshot missing: ${shot.src}`);
    assert.equal(pngSize(shot.src), shot.sizes, `screenshot size mismatch for ${shot.src}`);
    assert.ok(shot.sizes, 'screenshot needs sizes');
    factors.add(shot.form_factor);
  }
  assert.deepEqual([...factors].sort(), ['narrow', 'wide']);
  assert.ok(fs.existsSync(path.join(ROOT, 'html/404.html')), '404.html missing');
});
