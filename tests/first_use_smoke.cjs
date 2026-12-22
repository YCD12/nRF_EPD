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
  const nav = page.locator('#workspaceNav');
  if (width <= 760) {
    assert.equal(await nav.evaluate(el => getComputedStyle(el).position), 'fixed');
    await page.evaluate(() => window.scrollTo({top: 280, behavior:'instant'}));
    assert.equal(await page.evaluate(() => window.scrollY), 280);
    await click('#workspaceNav a[href="#todoWorkspace"]');
    await click('#workspaceNav a[href="#deviceConnection"]');
    await page.waitForFunction(() => Math.abs(window.scrollY - 280) < 2);
    assert(await nav.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
    await click('#workspaceNav a[href="#deviceConnection"]');
    await page.waitForFunction(() => window.scrollY === 0);
  } else {
    assert.equal(await nav.evaluate(el => getComputedStyle(el).position), 'static');
  }
  await page.evaluate(() => {
    ConsoleUI.rememberDevice('a', 'NRF_EPD_A', 'Full');
    ConsoleUI.rememberDevice('b', 'NRF_EPD_B', 'Lite');
  });
  await click('#localDevices summary');
  await page.selectOption('#savedDevice', 'a');
  await page.fill('#deviceAlias', '书房');
  await click('#saveAlias');
  await click('#savePreset');
  await page.selectOption('#savedDevice', 'b');
  assert.equal(await page.inputValue('#deviceAlias'), '');
  assert(await page.isDisabled('#loadPreset'));
  await page.selectOption('#savedDevice', 'a');
  assert.equal(await page.inputValue('#deviceAlias'), '书房');
  await page.evaluate(() => { document.querySelector('#ditherContrast').value = '1.2'; });
  page.once('dialog', dialog => dialog.dismiss());
  await click('#loadPreset');
  assert.equal(await page.inputValue('#ditherContrast'), '1.2');
  page.once('dialog', dialog => dialog.accept());
  await click('#loadPreset');
  assert.equal(await page.inputValue('#ditherContrast'), '1.7');
  assert.equal(await page.locator('#todoCalendarList .todo-calendar-row').count(), 1);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await click('#localDevices summary');
  await click('.connection-log summary');
  page.once('dialog', dialog => dialog.accept());
  const file = page.waitForEvent('download');
  await click('#exportDiagnostics');
  const download = await file;
  assert.match(download.suggestedFilename(), /^epd-diagnostics-/);
  assert.match(fs.readFileSync(await download.path(),'utf8'), /固件.*[\s\S]*最近的连接日志/);
  await click('.connection-log summary');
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
  await page.goto('http://localhost/index.html#imageWorkspace');
  const png = await page.evaluate(() => {
    const source = document.createElement('canvas');
    source.width = 600; source.height = 300;
    const ctx = source.getContext('2d'), image = ctx.createImageData(600,300);
    crypto.getRandomValues(image.data.subarray(0, 60000));
    for (let i = 60000; i < image.data.length; i++) image.data[i] = (image.data[i-60000] + i) % 256;
    for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
    ctx.putImageData(image,0,0);
    return source.toDataURL().split(',')[1];
  });
  await page.setInputFiles('#imageFile', {name:'wide.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
  await page.waitForFunction(() => paintManager.photo && !pendingImage);
  const pixels = () => page.evaluate(() => canvas.toDataURL());
  const before = await pixels();
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await click('#editCrop');
  await page.locator('#canvas').scrollIntoViewIfNeeded();
  const box = await page.locator('#canvas').boundingBox();
  const x = box.x + box.width/2, y = box.y + box.height/2;
  await page.mouse.move(x,y);
  await page.mouse.down();
  await page.mouse.move(x+32,y);
  await page.mouse.up();
  assert(await page.evaluate(() => paintManager.photo.focusX < 0.5));
  await click('#cancelCrop');
  assert.equal(await pixels(), before);
  await click('[data-fit=stretch]');
  assert.equal(await page.inputValue('#imageFit'), 'stretch');
  await click('[data-fit=cover]');
  const centered = await pixels();
  await click('#editCrop');
  await click('#crop-zoom-in');
  assert(await page.evaluate(() => paintManager.photo.zoom > 1));
  await click('#cropActions .secondary:first-child');
  await click('#finishCrop');
  assert.equal(await pixels(), centered);
  await click('[data-fit=contain]');
  assert.equal(await pixels(), before);
  const key = await page.evaluate(() => JSON.parse(localStorage.canvasState).bitmapKey);
  assert(key);
  await page.evaluate(() => {
    const input = document.getElementById('ditherContrast');
    input.value = '1.4';
    input.dispatchEvent(new Event('input'));
  });
  await page.waitForFunction(() => previewWorker && !previewBusy && paintManager.imageAdjustments.contrast === 1.4);
  assert(await page.evaluate(() => {
    const expected = renderImageAdjustments(paintManager.baseImageData,imageAdjustmentSettings(),paintManager.photoFrame);
    return expected.data.every((v,i) => v === paintManager.processedBaseImageData.data[i]);
  }));
  await page.evaluate(() => {
    const input = document.getElementById('ditherContrast');
    input.value = '0.7';
    input.dispatchEvent(new Event('input'));
    previewImageAdjustments();
    input.value = '1.1';
    input.dispatchEvent(new Event('change'));
  });
  await page.waitForFunction(() => !previewBusy);
  assert.equal(await page.evaluate(() => paintManager.imageAdjustments.contrast), 1.1);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.canvasState).bitmapKey), key);
  const saved = await pixels();
  await page.reload();
  await page.waitForFunction(() => paintManager.baseImageData && !paintManager.pendingCanvasRestore);
  assert.equal((await pixels()) === saved, true, 'large bitmap and edits restored');
  await page.evaluate(() => {
    window.Worker = class { constructor() { throw new Error('unavailable'); } };
    const slider = document.getElementById('ditherStrength');
    slider.value = '1.8';
    slider.dispatchEvent(new Event('input'));
  });
  await page.waitForFunction(() => previewFailed && paintManager.imageAdjustments.strength === 1.8);
  assert(await page.evaluate(() => prepareCanvasExport() && !imageAdjustmentPending));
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
