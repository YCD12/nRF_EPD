// Optional browser test: node tests/first_use_smoke.cjs (Playwright and Chrome).
// All resources come from the working tree. No Bluetooth device is used.
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../html');

async function check(browser, width) {
  const page = await browser.newPage({ viewport: { width, height: 740 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
    if (url.origin !== 'http://localhost' || !file.startsWith(root + path.sep) || !fs.existsSync(file)) {
      return route.abort();
    }
    return route.fulfill({ path: file });
  });
  const click = selector => page.locator(selector).click();
  const next = () => click('[data-action=next]');
  const locked = async (value = true) => {
    await page.waitForFunction(expected => document.querySelector('.guide-panel [data-action=next]').disabled === expected, value);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  };
  const connection = connected => page.evaluate(value => window.ConsoleUI.updateConnection({ connected: value }), connected);
  const resource = data => page.evaluate(value => {
    window.ExternalResourceInstaller.guideState = () => ({ ready: true, completedInstalls: 0, ...value });
    window.FirstUseGuide.resourcesChanged();
  }, data);
  const target = selector => page.locator(selector + '.guide-target').waitFor();
  const open = async topic => {
    await click('#guideOpen');
    await click('[data-topic=' + topic + ']');
  };
  await page.goto('http://localhost/index.html#todoWorkspace');
  await page.locator('#todoCalendarText').fill('明天上午核对日历');
  await click('#todoTomorrow');
  await click('#todoCalendarSubmit');
  await click('#todoPreviewStart');
  assert.equal(await page.locator('#todoCalendarList [data-phase=active]').count(), 1);
  await click('#todoPreviewEnd');
  assert.equal(await page.locator('#todoCalendarList [data-phase=expired]').count(), 1);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', {name: '删除 明天上午核对日历'}).click();
  await click('#todoUndoRemove');
  assert.equal(await page.locator('#todoCalendarList .todo-calendar-row').count(), 1);
  await page.evaluate(() => {
    document.querySelector('#ditherContrast').value = '1.7';
    document.querySelector('#ditherContrast').dispatchEvent(new Event('change'));
  });
  await page.goto('http://localhost/index.html');
  await page.reload();
  assert.equal(await page.inputValue('#ditherContrast'), '1.7');
  await page.evaluate(() => {
    window.ConsoleUI.updateConnection({ connected: true, idleSeconds: 1 });
  });
  await page.locator('#idleNotice').waitFor();
  const notice = await page.locator('#idleNotice').boundingBox();
  assert(notice.x >= 0 && notice.x + notice.width <= width);
  await page.evaluate(() => window.ConsoleUI.updateConnection({ connected: false, idleSeconds: 0 }));
  assert(await page.locator('#idleNotice').isHidden());

  await open('start');
  await target('#connectbutton');
  await locked();
  await connection(true);
  await target('.header-device-info');
  await click('[data-action=back]');
  await target('#connectionBadge');
  await next();
  await next();
  await target('#externalResourceRefresh');
  await locked();
  await resource({ state: 'error', message: '读取超时' });
  await page.getByText(/读取超时/).first().waitFor();
  await locked();
  await resource({ state: 'unchecked' });
  await target('#externalResourceReadback');
  await locked();
  await resource({ state: 'blank', read: 1 });
  await locked(false);
  await next();
  await target('#externalResourceStatus');
  assert.match(await page.locator('.guide-copy p').innerText(), /未安装/);
  await next();
  await target('#resourceGenerateDefault');
  await next();
  await target('label:has(#resourceMigrationImport)');
  await next();
  await target('#resourceEditorStatus');
  await resource({ state: 'blank', ready: false });
  await target('#resourceGenerate');
  await locked();
  await resource({ state: 'blank' });
  await locked(false);
  await next();
  await target('#externalResourceInstall');
  await locked();
  await resource({ attempt: 'failed', retry: true, error: '写入中断' });
  await target('#externalResourceRetry');
  await locked();
  await resource({ attempt: 'complete', completedInstalls: 1, read: 1 });
  await target('#externalResourceRecoveryStatus');
  await connection(false);
  await target('#connectbutton');
  await locked();
  await connection(true);
  await target('#externalResourceRefresh');
  await locked();
  await resource({ state: 'verified', read: 2, differentDevice: true });
  await target('#connectionBadge');
  await locked();
  await resource({ state: 'missing', message: '字体资源', read: 2 });
  await page.locator('.guide-copy p').filter({ hasText: '字体资源' }).waitFor();
  await locked();
  await resource({ state: 'verified', read: 3 });
  await locked(false);
  await next();
  await target('#deviceResourceVersions');
  await next();
  await target('#weekStart');
  await next();
  await target('#calendarmodebutton');
  await locked();
  await page.evaluate(() => window.FirstUseGuide.modeResult(1, false));
  await locked();
  await page.evaluate(() => window.FirstUseGuide.modeResult(1, true));
  await locked(false);
  await next();
  await open('start');
  await next();
  await target('#externalResourceStatus');
  await next();
  await target('#externalResourceStatus');
  await next();
  await target('#weekStart');
  await click('[data-action=back]');
  await target('#externalResourceStatus');
  await resource({ state: 'missing', message: '字体资源' });
  await page.locator('.guide-copy p').filter({ hasText: '字体资源' }).waitFor();
  await next();
  await target('#resourceGenerateDefault');
  await connection(false);
  await target('#connectbutton');
  await locked();
  await connection(true);
  await target('.header-device-info');
  await page.evaluate(() => { window.deviceWorkspaceAvailable = id => id !== 'externalResources'; });
  await open('start');
  await target('.header-device-info');
  await next();
  await target('#weekStart');
  await open('upgrade');
  await next();
  await target('#openDfuPageButton');
  await click('#openDfuPageButton');
  await target('#dfuSelfCheckButton');
  await locked();
  const change = state => page.evaluate(value => {
    window.getDfuPageState = () => value;
    window.onDfuPageStateChange(value);
  }, state);
  await page.evaluate(() => Object.defineProperty(navigator, 'bluetooth', { value: {
    requestDevice() { throw new Error('unexpected Bluetooth request'); },
    getAvailability: async () => false
  }}));
  await click('#dfuSelfCheckButton');
  await page.locator('.guide-copy p').filter({ hasText: '自检失败' }).waitFor();
  await locked();
  await page.evaluate(() => { navigator.bluetooth.getAvailability = async () => true; });
  await click('#dfuSelfCheckButton');
  await target('#dfuPackageFile');
  await locked();
  await page.setInputFiles('#dfuPackageFile', { name: 'bad.zip', mimeType: 'application/zip', buffer: Buffer.from('bad') });
  await page.locator('#dfuStatus.error').waitFor();
  assert.match(await page.locator('.guide-copy p').innerText(), /重新选择/);
  await locked();
  await change({ selfCheckPassed: true, packageReady: true });
  await locked(false);
  await next();
  await target('#dfuSwitchModeButton');
  await locked();
  const pending = { selfCheckPassed: true, packageReady: true, hasPendingSession: true, nameConfirmed: true, expectedName: 'EPD-DFU-123' };
  await change(pending);
  await target('#dfuStartButton');
  assert.match(await page.locator('.guide-copy p').innerText(), /EPD-DFU-123/);
  await change({ ...pending, busy: true, hasBootloader: true });
  await target('#dfuStatus');
  await locked();
  assert(await page.isDisabled('[data-action=back]'));
  await change({ selfCheckPassed: true, packageReady: true, error: '升级中断，请重新操作' });
  await target('#dfuPackageFile');
  assert.match(await page.locator('.guide-copy p').innerText(), /重新操作/);
  if (width <= 375) {
    await open('retry');
    await next();
    await target('#dfuManualPickButton');
    await change({ ...pending, busy: true, hasBootloader: true });
    await target('#dfuStatus');
    await locked();
  }
  await change({ canVerify: true });
  await target('#dfuVerifyButton');
  await locked();
  await change({ transferConfirmed: true });
  await target('#dfuBackButton');
  await click('#dfuBackButton');
  await target('#connectbutton');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.guide-target').count(), 0);
  assert.deepEqual(errors, []);
  await page.close();
}

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    for (const width of [320, 375, 960, 1280]) await check(browser, width);
  } finally {
    await browser.close();
  }
})();
