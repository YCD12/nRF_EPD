// Optional: node tests/offline_smoke.cjs [local-ota.zip] (Playwright and Chrome).
// Serve only the console under a nested path. No BLE device is selected.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const root = path.resolve(__dirname, '../html');
const prefix = '/epd/html/';
const mime = { '.html':'text/html; charset=utf-8', '.js':'application/javascript',
  '.css':'text/css', '.png':'image/png', '.json':'application/json', '.webmanifest':'application/manifest+json' };
let broken = true, upgrade = false;
const sw = fs.readFileSync(path.join(root, 'sw.js'), 'utf8');
const version = sw.match(/const ASSET_VERSION = '([^']+)'/)[1];
const cacheVersion = sw.match(/const CACHE_VERSION = '([^']+)'/)[1];
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const file = path.resolve(root, url.pathname.slice(prefix.length) || 'index.html');
  if (!url.pathname.startsWith(prefix) || !file.startsWith(root + path.sep) ||
      !fs.existsSync(file) || !fs.statSync(file).isFile()) return res.writeHead(404).end();
  if (broken && file.endsWith('font_sync.js'))
    return res.writeHead(200, {'Content-Type':'text/html'}).end('<html>deployment error</html>');
  res.writeHead(200, {'Content-Type': mime[path.extname(file)] || 'application/octet-stream', 'Cache-Control':'no-store'});
  if (upgrade && (file.endsWith('.html') || file.endsWith('sw.js'))) {
    res.end(fs.readFileSync(file, 'utf8').replaceAll(version, version + 'test')
      .replaceAll(cacheVersion, cacheVersion + '-test'));
    return;
  }
  fs.createReadStream(file).pipe(res);
});

async function check(browser) {
  const context = await browser.newContext({viewport:{width: 375,height: 790}});
  const base = 'http://127.0.0.1:' + server.address().port + prefix;
  const page = await context.newPage();
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  const click = selector => page.locator(selector).click();
  const status = () => page.locator('#offlineStatus').innerText();
  await page.goto(base);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await click('#syncCenter > summary');
  assert(await page.locator('#syncSelected').isDisabled());
  assert(await page.locator('#syncClockOnly').isChecked());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await click('#syncCenter > summary');
  await click('#offlinePanel > summary');
  await page.waitForFunction(() => document.querySelector('#offlineStatus').textContent.includes('缺少'));
  await click('#offlineDownload');
  await page.waitForFunction(() => !document.querySelector('#offlineCheck').disabled);
  console.log(await status());
  assert.match(await status(), /缺少 1 项/);
  await click('#offlineMissing summary');
  assert.match(await page.locator('#offlineFiles').innerText(), /font_sync/);
  broken = false;
  await click('#offlineDownload');
  await page.waitForFunction(() => document.querySelector('#offlineStatus').textContent.includes('已齐备'));
  console.log(await status());
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.equal(await page.evaluate(() => typeof ExternalResourceEditor), 'undefined');
  // Even a successful HTTP response may contain the hosting site's error page.
  broken = true;
  const usableScript = await page.evaluate(async () => {
    const version = new URL(document.querySelector('#ditherScript').src).search;
    const response = await fetch('js/font_sync.js' + version);
    return response.headers.get('content-type').includes('javascript');
  });
  assert(usableScript, 'cached script should survive a 200 HTML error page');
  broken = false;
  await page.evaluate(async () => {
    const cache = await caches.open((await caches.keys()).find(key => key.startsWith('epd-console-')));
    await cache.put('resources/fonts/u8g2_font_wqy9_t_lunar.bin', new Response(new Uint8Array([1])));
    await cache.put('dfu.html', await cache.match('index.html'));
  });
  await click('#offlineCheck');
  await page.waitForFunction(() => !document.querySelector('#offlineCheck').disabled);
  assert.match(await status(), /缺少 2 项/);
  await click('#offlineDownload');
  await page.waitForFunction(() => document.querySelector('#offlineStatus').textContent.includes('已齐备'));
  await page.evaluate(() => localStorage.setItem('epd.testDraft','retained'));
  await context.setOffline(true);
  await page.goto(base + 'index.html?offline=1');
  await click('#offlinePanel > summary');
  await page.waitForFunction(() => document.querySelector('#offlineStatus').textContent.includes('已齐备'));
  assert(await page.isDisabled('#offlineDownload'));
  assert.equal(await page.evaluate(() => localStorage.getItem('epd.testDraft')), 'retained');
  await click('#workspaceNav a[href="#todoWorkspace"]');
  await page.evaluate(() => ConsoleUI.ensureLazyWorkspaceBundle());
  await page.locator('#todoCalendarText').fill('离线待办');
  await click('#todoTomorrow');
  await click('#todoRepeat summary');
  await click('#todoRepeatAdd');
  assert.equal(await page.locator('#todoCalendarList .todo-calendar-row').count(),3, await page.locator('#todoCalendarStatus').textContent());
  await page.evaluate(() => ExternalResourceEditor.ensureReady());
  assert(await page.evaluate(() => ExternalResourceInstaller.getBundle()?.packages.length > 0),
    await page.locator('#resourceEditorStatus').textContent());
  await click('#workspaceNav a[href="#calendarWorkspace"]');
  await page.fill('#calendarAnnotationDate', '2027-01-02');
  await page.fill('#calendarAnnotationLabel', '出行');
  await click('#calendarAnnotationSubmit');
  assert.match(await page.locator('#calendarAnnotationCount').innerText(), /^1 /);
  await click('#workspaceNav a[href="#imageWorkspace"]');
  await page.setInputFiles('#imageFile', path.join(root, 'icons/icon-192.png'));
  await page.waitForFunction(() => paintManager.photo && !pendingImage);
  await click('[data-image-preset=comic]');
  await page.evaluate(() => {
    const input = document.querySelector('#ditherContrast');
    input.value = '1.5';
    input.dispatchEvent(new Event('input'));
  });
  await page.waitForFunction(() => previewWorker && !previewBusy && paintManager.imageAdjustments.contrast === 1.5);
  assert(await page.evaluate(() => prepareCanvasExport()));
  assert.equal(await page.inputValue('#ditherAlg'), 'atkinson');
  await page.goto(base + 'dfu.html?offline=1');
  for (const file of process.argv.slice(2)) {
    await page.setInputFiles('#dfuPackageFile', file);
    await page.waitForFunction(name => document.querySelector('#dfuStatus').textContent.includes('固件包已就绪：' + name), path.basename(file));
    console.log(await page.locator('#dfuStatus').innerText());
  }
  await page.goto(base + 'legacy/index.html');
  assert(await page.evaluate(() => typeof updateImage === 'function'));
  await page.goto(base);
  await page.locator('#connectbutton').waitFor();
  // Test that a new worker refreshes an opted-in package before activation.
  await context.setOffline(false);
  upgrade = broken = true;
  const failedState = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    return new Promise((resolve, reject) => {
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        worker.addEventListener('statechange', () => {
          if (['redundant','installed'].includes(worker.state)) resolve(worker.state);
        });
      }, {once:true});
      registration.update().catch(reject);
      setTimeout(() => reject(Error('Expected update attempt')), 12000);
    });
  });
  assert.equal(failedState, 'redundant');
  await context.setOffline(true);
  await page.reload();
  await page.evaluate(() => ConsoleUI.ensureLazyWorkspaceBundle());
  assert(await page.evaluate(v => document.querySelector('#ditherScript').src.endsWith(v), version));
  console.log('Incomplete update retained previous offline version');
  broken = false;
  await context.setOffline(false);
  await page.evaluate(async () => (await navigator.serviceWorker.ready).update());
  await page.locator('#swUpdateReload').waitFor();
  await Promise.all([page.waitForEvent('load'), click('#swUpdateReload')]);
  await page.waitForFunction(v => document.querySelector('#ditherScript').src.endsWith(v + 'test'), version);
  await context.setOffline(true);
  await page.reload();
  await click('#offlinePanel > summary');
  await page.waitForFunction(() => document.querySelector('#offlineStatus').textContent.includes('已齐备'));
  assert((await status()).includes(version + 'test'));
  assert.equal(await page.evaluate(() => localStorage.getItem('epd.testDraft')), 'retained');
  console.log('Updated offline package:', await status());
  assert.deepEqual(errors, []);
  console.log('Offline workspaces, resource generation, DFU and legacy navigation passed');
  await context.close();
}

(async () => {
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  let browser;
  try {
    browser = await chromium.launch({channel:'chrome'});
    await check(browser);
  } finally {
    await browser?.close();
    server.close();
  }
})();
