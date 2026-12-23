'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEventListeners } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createZip } = require('../html/js/resource_archive.js');

const source = fs.readFileSync(path.join(__dirname, '../html/js/dfu.js'), 'utf8');
const uuid = number => `8ec9000${number}-f315-4f60-9fb8-838830daea50`;
const temporaryName = 'EPD-DFU-12345678';
const full750 = [0x21, 1, 0xff, 0x10];
const lite750 = [0x21, 1, 0x03, 0x7e];
const lite420 = [0x21, 1, 0x1b, 0x7f];
const lite420BW = [...lite420, 0x04];

function characteristic(number, response, result = () => 1) {
  const target = new EventTarget();
  target.uuid = uuid(number);
  target.properties = { indicate: true };
  target.writes = [];
  target.startNotifications = async () => {};
  target.writeValueWithResponse = async payload => {
    target.writes.push(Array.from(payload));
    target.value = new DataView(Uint8Array.of(response, payload[0], result(payload)).buffer);
    target.dispatchEvent(new Event('characteristicvaluechanged'));
  };
  return target;
}

function peripheral(name, id, characteristics, identity = full750) {
  const target = new EventTarget();
  target.id = id;
  target.name = name;
  target.gatt = {
    connected: false,
    async connect() { this.connected = true; return this; },
    disconnect() {
      this.connected = false;
      target.dispatchEvent(new Event('gattserverdisconnected'));
    },
    async getPrimaryService(uuid) {
      if (uuid === 0xfe59) return { getCharacteristics: async () => characteristics };
      assert.equal(uuid, '62750001-d828-918d-fb46-b6c11c675aec');
      return { async getCharacteristic(uuid) {
        if (uuid === '62750002-d828-918d-fb46-b6c11c675aec') return target.telemetry;
        assert.equal(uuid, '62750003-d828-918d-fb46-b6c11c675aec');
        return { readValue: async () => new DataView(Uint8Array.from(identity).buffer) };
      } };
    },
  };
  return target;
}

function packageFile(tag = 'EPD750ID', identity = full750, mutate = () => {}) {
  const bin = Uint8Array.of(1, 2, 3, ...Buffer.from(tag), ...identity);
  const dat = require('./dfu_application_dat.cjs')(bin);
  mutate(dat, bin);
  const manifest = { manifest: { application: { dat_file: 'app.dat', bin_file: 'app.bin' } } };
  return { name: 'app-ota.zip', arrayBuffer: async () => createZip([
    { name: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
    { name: 'app.dat', bytes: dat },
    { name: 'app.bin', bytes: bin },
  ]).buffer };
}

async function fixture({ renameResult = 1, enterResult = 1, confirm = false, handoff = null, interrupt = false,
  identity = full750, firmware = packageFile(), reports = ['v=3150'] } = {}) {
  const picks = [];
  const requests = [];
  const confirmations = [];
  const elements = new Map();
  const transfers = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      dataset: {}, style: {}, classList: { toggle() {}, remove() {} }, listeners: new Map(),
      value: id === 'dfuPrnValue' ? '12' : '',
      addEventListener(name, handler) { this.listeners.set(name, handler); },
    });
    return elements.get(id);
  };
  const button = characteristic(3, 0x20, payload => payload[0] === 2 ? renameResult : enterResult);
  const control = characteristic(1, 0x60);
  const app = peripheral('NRF_EPD_ONE', 'app', [button], identity);
  app.telemetry = new EventTarget();
  app.telemetry.properties = { notify: true };
  app.telemetry.startNotifications = async () => {
    // Firmware queues this burst as soon as the notification descriptor is written.
    for (const text of ['config', 'mtu=247 rle=1', ...reports]) {
      app.telemetry.value = new DataView(new TextEncoder().encode(text).buffer);
      app.telemetry.dispatchEvent(new Event('characteristicvaluechanged'));
    }
  };
  const boot = peripheral(temporaryName, 'boot', [control, characteristic(2)]);
  const window = { confirm(message) { confirmations.push(message); return Array.isArray(confirm) ? confirm.shift() : confirm; } };
  const context = { window, TextEncoder, TextDecoder, crypto: {
    subtle: require('node:crypto').webcrypto.subtle,
    getRandomValues(bytes) { bytes.set([0x12, 0x34, 0x56, 0x78]); return bytes; },
  }, setTimeout, clearTimeout,
    navigator: { bluetooth: { async requestDevice(options) {
      requests.push(JSON.parse(JSON.stringify(options)));
      const selected = picks.shift();
      if (selected instanceof Error) throw selected;
      assert.ok(selected, 'unexpected device chooser');
      return selected;
    } } },
    document: { getElementById: element }, addLog() {},
    transfer(image, device) {
      assert.equal(device, boot);
      transfers.push(image);
      if (image === 'firmware' && interrupt) {
        interrupt = false;
        boot.gatt.disconnect();
        throw new Error('link lost');
      }
    },
  };
  // The byte-for-byte transfer and CRC state machine are tested separately.
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/, `
    LocalSecureDfu.prototype.delayPromise = async () => {};
    LocalSecureDfu.prototype.transfer = async function (_bytes, image) { transfer(image, this.connectedDevice); };
  })();`), context);
  window.initDfuPanel(handoff);
  const file = element('dfuPackageFile');
  await file.listeners.get('change')({ target: { files: [firmware] } });
  return {
    app, boot, button, control, picks, requests, confirmations, transfers, element, window,
    click: id => element(id).listeners.get('click')(),
    status: () => element('dfuStatus').textContent,
  };
}

test('sets a per-device name before ENTER, waits for a separate click, then verifies the original app', async () => {
  const f = await fixture({ confirm: true });
  const outcomes = [];
  f.window.SiteStats = { identity() {}, transfer(name, success) { outcomes.push([name, success]); } };
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.equal(f.requests.length, 1);
  assert.match(f.confirmations[0], /NRF_EPD_ONE[\s\S]*3\.15 V（3150 mV）[\s\S]*电池电量充足/);
  assert.equal(getEventListeners(f.app.telemetry, 'characteristicvaluechanged').length, 0);
  assert.deepEqual(f.button.writes, [[2, temporaryName.length, ...Buffer.from(temporaryName)], [1]]);
  assert.equal(f.window.getDfuPageState().expectedName, temporaryName);
  assert.match(f.element('dfuPrecheck').textContent, /DFU 应用版本: 0xaa/);
  const cancelled = new Error('chooser cancelled');
  cancelled.name = 'NotFoundError';
  f.picks.push(cancelled, f.boot);
  await f.click('dfuStartButton');
  assert.equal(f.element('dfuPackageFile').disabled, true);
  assert.deepEqual(f.transfers, []);
  assert.deepEqual(outcomes, [], 'cancelling the chooser is not a write attempt');
  f.app.name = temporaryName;
  await f.click('dfuStartButton');
  assert.deepEqual(outcomes, [['NRF_EPD_ONE', true]], 'use the name captured before switching to DFU');
  f.app.name = 'NRF_EPD_ONE';
  assert.deepEqual(f.requests.slice(1).map(request => request.filters), [[{ name: temporaryName }], [{ name: temporaryName }]]);
  assert.deepEqual(f.control.writes, [[2, 12, 0]]);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
  assert.match(f.status(), /Bootloader 已确认/);
  await f.click('dfuVerifyButton');
  assert.match(f.status(), /NRF_EPD_ONE 恢复运行.*0x21/);
  assert.equal(f.confirmations.length, 1, 'no duplicate prompt when picking the bound bootloader or verifying');
});

for (const id of ['dfuSwitchModeButton', 'dfuCompatSwitchButton']) {
  test(`critical voltage stops ${id} before any DFU write and permits a fresh check`, async () => {
    const reports = ['v=2699'];
    const f = await fixture({ reports, confirm: true });
    f.picks.push(f.app, f.app);
    await f.click(id);
    assert.match(f.status(), /2699 mV.*已阻止升级/);
    assert.deepEqual(f.confirmations, []);
    assert.deepEqual(f.button.writes, []);
    assert.equal(f.app.gatt.connected, false);
    assert.equal(f.window.getDfuPageState().hasPendingSession, false);
    reports[0] = 'v=2700';
    await f.click(id);
    assert.match(f.confirmations[0], /2700 mV.*[\s\S]*电量偏低/);
    assert.deepEqual(f.button.writes.at(-1), [1]);
  });
  test(`cancelling the low battery prompt before ${id} leaves the app untouched`, async () => {
    const f = await fixture({ reports: ['v=3150bad', 'v=2800'] });
    f.picks.push(f.app);
    await f.click(id);
    assert.match(f.confirmations[0], /2\.80 V（2800 mV）[\s\S]*电量偏低.*更换电池/);
    assert.deepEqual(f.button.writes, []);
    assert.equal(f.app.gatt.connected, false);
    assert.equal(f.window.getDfuPageState().hasPendingSession, false);
    assert.equal(f.window.getDfuPageState().packageReady, true);
    assert.match(f.status(), /已取消升级/);
  });
}

test('each device selection gets a fresh reading, with a manual reminder for unavailable voltage', async () => {
  const reports = ['v=2801'];
  const f = await fixture({ reports, confirm: [false, true] });
  f.picks.push(f.app, f.app);
  await f.click('dfuSwitchModeButton');
  assert.match(f.confirmations[0], /2801 mV/);
  assert.doesNotMatch(f.confirmations[0], /偏低/);
  reports[0] = 'v=0';
  await f.click('dfuSwitchModeButton');
  assert.match(f.confirmations[1], /未读取到设备电压[\s\S]*手动检查电池电量/);
  assert.doesNotMatch(f.confirmations[1], /2801|偏低/);
  assert.equal(f.button.writes.length, 2);
});

test('a missing battery notification falls back to a manual check and removes the listener', async () => {
  const f = await fixture({ reports: [] });
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.match(f.confirmations[0], /手动检查电池电量/);
  assert.equal(getEventListeners(f.app.telemetry, 'characteristicvaluechanged').length, 0);
  assert.deepEqual(f.button.writes, []);
});

test('a disconnect while checking voltage cannot trigger a switch or a confirmation', async () => {
  const f = await fixture({ confirm: true });
  f.app.telemetry.startNotifications = async () => f.app.gatt.disconnect();
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.match(f.status(), /检查电池电量时设备已断开/);
  assert.deepEqual(f.confirmations, []);
  assert.deepEqual(f.button.writes, []);
});

test('the same name with a different application identity is rejected before switching', async () => {
  const f = await fixture({ handoff: { deviceName: 'NRF_EPD_ONE', deviceId: 'target-other-id' } });
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.deepEqual(f.requests[0].filters, [{ name: f.app.name }]);
  assert.deepEqual(f.button.writes, []);
  assert.match(f.status(), /与主界面记录的设备不同/);
});

test('busy name storage never falls through to ENTER', async () => {
  const f = await fixture({ renameResult: 6, confirm: true });
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.match(f.status(), /设备仍在保存.*第 2 步/);
  assert.deepEqual(f.button.writes.map(w => w[0]), [2]);
  assert.equal(f.app.gatt.connected, false);
});

test('busy ENTER during compatible switching leaves the page ready for a new attempt', async () => {
  const f = await fixture({ enterResult: 6, confirm: true });
  f.picks.push(f.app);
  await f.click('dfuCompatSwitchButton');
  assert.match(f.status(), /设备正忙.*第 2 步/);
  assert.deepEqual(f.button.writes, [[1]]);
  assert.equal(f.window.getDfuPageState().hasPendingSession, false);
  assert.equal(f.app.gatt.connected, false);
});

test('a declined temporary name offers DfuTarg recovery and requires confirmation before writing', async () => {
  const f = await fixture({ renameResult: 2, confirm: [true, false] });
  f.boot.name = 'DfuTarg';
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  assert.equal(f.window.getDfuPageState().nameConfirmed, false);
  await f.click('dfuStartButton');
  assert.ok(f.requests[1].filters.some(filter => filter.name === 'DfuTarg'));
  assert.match(f.confirmations[1], /确认.*DfuTarg|DfuTarg.*确认/);
  assert.deepEqual(f.transfers, []);
});

test('recovery rejects an application with the DFU service but without bootloader characteristics', async () => {
  const f = await fixture({ confirm: true });
  f.picks.push(f.app);
  await f.click('dfuManualPickButton');
  assert.match(f.status(), /缺少 Nordic DFU 数据特征/);
  assert.deepEqual(f.button.writes, []);
  assert.deepEqual(f.transfers, []);
  assert.equal(f.window.getDfuPageState().hasBootloader, false);
});

test('compatible switching only sends ENTER and offers the recovery chooser', async () => {
  const f = await fixture({ confirm: true });
  const outcomes = [];
  f.app.name = 'NRF_EPD_1234';
  f.window.SiteStats = { identity() {}, transfer(name, success) { outcomes.push([name, success]); } };
  f.boot.name = 'DfuTarg';
  f.picks.push(f.app, f.boot);
  await f.click('dfuCompatSwitchButton');
  assert.deepEqual(f.button.writes, [[1]]);
  await f.click('dfuStartButton');
  assert.equal(f.confirmations.length, 2);
  assert.match(f.confirmations[0], /电池电量/);
  assert.match(f.confirmations[1], /DfuTarg/);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
  assert.equal(f.window.getDfuPageState().canVerify, false);
  assert.match(f.status(), /连接实际升级的设备/);
  assert.deepEqual(outcomes, [[null, true]], 'generic bootloader success has no verified application identity');
});

test('a confirmed temporary name cannot be replaced by a generic DfuTarg', async () => {
  const f = await fixture({ confirm: true });
  f.boot.name = 'DfuTarg';
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuManualPickButton');
  assert.deepEqual(f.requests[1].filters, [{ name: temporaryName }]);
  assert.match(f.status(), new RegExp(temporaryName));
  assert.equal(f.confirmations.length, 1);
  assert.match(f.confirmations[0], /电池电量/);
  assert.deepEqual(f.control.writes, []);
  assert.deepEqual(f.transfers, []);
});

test('standalone recovery requires physical confirmation and cannot verify an application identity', async () => {
  const f = await fixture({ confirm: true, firmware: packageFile('EPD420ID', lite420) });
  f.boot.name = 'DfuTarg';
  f.picks.push(f.boot);
  await f.click('dfuManualPickButton');
  assert.match(f.confirmations[0], /4\.2 寸 SSD1619 Lite.*无法读取/);
  assert.match(f.confirmations[0], /手动检查电池电量/);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
  assert.equal(f.window.getDfuPageState().canVerify, false);
});

for (const [tag, packageIdentity, identity] of [
  ['EPD420ID', lite420, full750],
  ['EPD750ID', full750, lite420],
  ['EPD750ID', lite750, full750],
  ['EPD420ID', lite420, lite420BW],
  ['EPD420BW', lite420BW, lite420],
]) {
  test(`mismatch prompts for ${packageIdentity} on ${identity} before either switch path`, async () => {
    for (const id of ['dfuSwitchModeButton', 'dfuCompatSwitchButton']) {
      const f = await fixture({ identity, firmware: packageFile(tag, packageIdentity), confirm: [false, true] });
      f.picks.push(f.app, f.app);
      await f.click(id);
      assert.match(f.confirmations[0], /型号不同[\s\S]*设备[\s\S]*升级包[\s\S]*3150 mV/);
      assert.deepEqual(f.button.writes, []);
      assert.equal(f.app.gatt.connected, false);
      assert.equal(f.window.getDfuPageState().hasPendingSession, false);
      await f.click(id);
      assert.deepEqual(f.button.writes.at(-1), [1]);
      assert.equal(f.window.getDfuPageState().hasPendingSession, true);
    }
  });
}

test('a corrupted ZIP entry fails before Bluetooth selection', async () => {
  const data = await packageFile().arrayBuffer();
  const bytes = Buffer.from(data);
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  assert.ok(central > 0);
  bytes[central + 16] ^= 1;
  const f = await fixture({ firmware: { name: 'bad.zip', arrayBuffer: async () => data } });
  assert.match(f.status(), /CRC/);
  assert.equal(f.window.getDfuPageState().packageReady, false);
  assert.deepEqual(f.requests, []);
});

test('invalid signature fields, BIN digest and size are rejected before the chooser', async () => {
  for (const [mutate, message] of [
    [(dat) => dat[dat.length - 66] = 34, /签名字段/],
    [(dat) => dat[dat.length - 65] = 63, /签名字段/],
    [(_, bin) => bin[0] ^= 1, /SHA-256/],
    [(dat) => dat[dat.indexOf(56) + 1]++, /长度/],
  ]) {
    const f = await fixture({ firmware: packageFile('EPD750ID', full750, mutate) });
    assert.match(f.status(), message);
    assert.equal(f.window.getDfuPageState().packageReady, false);
    assert.deepEqual(f.requests, []);
  }
});

test('reboot verification distinguishes revisions using the same BLE protocol', async () => {
  const rev = n => [...full750, 255, 15, 70, 87, n, 0];
  const identity = rev(1);
  const f = await fixture({ identity, firmware: packageFile('EPD750ID', rev(2)), confirm: true });
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  assert.match(f.confirmations[0], /r1 → r2/);
  await f.click('dfuStartButton');
  await f.click('dfuVerifyButton');
  assert.match(f.status(), /预期固件 r2.*r1/);
  identity[8] = 2;
  await f.click('dfuVerifyButton');
  assert.match(f.status(), /升级完成.*r2/);
});

test('4.2 package matches the 4.2 application and displays its product', async () => {
  const f = await fixture({ confirm: true, identity: lite420, firmware: packageFile('EPD420ID', lite420) });
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuStartButton');
  assert.match(f.element('dfuPrecheck').textContent, /4\.2 寸 SSD1619 Lite/);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
  assert.equal(f.window.getDfuPageState().canVerify, true);
});

test('4.2 BW recognizes the black/white application and updates it', async () => {
  const f = await fixture({ confirm: true, identity: lite420BW, firmware: packageFile('EPD420BW', lite420BW) });
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuStartButton');
  assert.match(f.element('dfuPrecheck').textContent, /4\.2 寸 SSD1619 Lite 黑白/);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
});

test('version-only 0x20 keeps the battery prompt without asking for model confirmation', async () => {
  const f = await fixture({ identity: [0x20] });
  f.app.telemetry.startNotifications = async () => { throw new Error('unsupported'); };
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.match(f.confirmations[0], /NRF_EPD_ONE.*0x20.*不支持上报型号[\s\S]*7\.5 寸 UC8179 Full/);
  assert.doesNotMatch(f.confirmations[0], /确认型号|核对实物/);
  assert.match(f.confirmations[0], /手动检查电池电量/);
  assert.equal(f.confirmations.length, 1);
  assert.deepEqual(f.button.writes, []);
  assert.equal(f.app.gatt.connected, false);
});

test('compatible switching on 0x20 retains the low battery warning and DfuTarg identity check', async () => {
  const f = await fixture({ identity: [0x20], reports: ['v=2700'], confirm: [true, false] });
  f.boot.name = 'DfuTarg';
  f.picks.push(f.app, f.boot);
  await f.click('dfuCompatSwitchButton');
  assert.equal(f.confirmations.length, 1);
  assert.doesNotMatch(f.confirmations[0], /确认型号|核对实物/);
  assert.match(f.confirmations[0], /2700 mV[\s\S]*电量偏低/);
  assert.deepEqual(f.button.writes, [[1]]);
  await f.click('dfuStartButton');
  assert.match(f.confirmations[1], /DfuTarg.*核对实物型号/);
  assert.deepEqual(f.transfers, []);
});

test('other unknown or truncated identities still require manual model confirmation', async () => {
  for (const identity of [[0x21], [0x20, 1]]) {
    const f = await fixture({ identity });
    f.picks.push(f.app);
    await f.click('dfuSwitchModeButton');
    assert.match(f.confirmations[0], /型号未上报.*手动确认型号匹配/);
    assert.deepEqual(f.button.writes, []);
  }
});

for (const [tag, identity, message] of [
  ['', full750, /缺少产品标识/],
  ['EPD420ID', full750, /产品标识与能力位不一致/],
  ['EPD420ID', lite420BW, /产品标识与能力位不一致/],
  ['EPD750IDEPD420ID', full750, /产品标识不完整或重复/],
  ['EPD420BW', lite420, /产品标识不完整或重复/],
  ['EPD420BW', [...lite420, 0x02], /产品标识与能力位不一致/],
]) {
  test(`rejects an application package with invalid target metadata ${JSON.stringify(tag)}`, async () => {
    const f = await fixture({ firmware: packageFile(tag, identity) });
    assert.match(f.status(), message);
    assert.equal(f.window.getDfuPageState().packageReady, false);
    await f.click('dfuSwitchModeButton');
    await f.click('dfuManualPickButton');
    assert.deepEqual(f.requests, []);
  });
}

test('an interruption releases the session and requires a new user selection', async () => {
  const f = await fixture({ confirm: true, interrupt: true });
  const outcomes = [];
  f.window.SiteStats = { identity() {}, transfer(name, success) { outcomes.push([name, success]); } };
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuStartButton');
  assert.match(f.status(), /link lost/);
  assert.equal(f.window.getDfuPageState().hasPendingSession, false);
  assert.equal(f.element('dfuPackageFile').disabled, false);
  assert.match(f.element('dfuRetryInfo').textContent, /重新操作升级.*第 2 步.*第 3 步/);
  await f.click('dfuStartButton');
  assert.equal(f.requests.length, 2);
  f.picks.push(f.boot);
  await f.click('dfuManualPickButton');
  assert.equal(f.requests.length, 3);
  assert.deepEqual(f.transfers, ['init', 'firmware', 'init', 'firmware']);
  assert.deepEqual(outcomes, [[null, false], [null, true]]);
  assert.equal(f.confirmations.length, 2);
  assert.match(f.status(), /Bootloader 已确认/);
});

for (const [name, wrong] of [['product', lite420BW], ['protocol', [0x22, ...full750.slice(1)]]]) {
  test('post-DFU verification rejects wrong ' + name + ' and allows another read', async () => {
    const identity = [...full750];
    const f = await fixture({confirm: true, identity});
    f.picks.push(f.app, f.boot);
    await f.click('dfuSwitchModeButton');
    await f.click('dfuStartButton');
    identity.splice(0, identity.length, ...wrong);
    await f.click('dfuVerifyButton');
    assert.match(f.status(), /型号或协议版本与固件包不一致/);
    assert.equal(f.window.getDfuPageState().canVerify, true);
    identity.splice(0, identity.length, ...full750);
    await f.click('dfuVerifyButton');
    assert.match(f.status(), /恢复运行.*0x21/);
  });
}
