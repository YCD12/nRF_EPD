'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
        assert.equal(uuid, '62750003-d828-918d-fb46-b6c11c675aec');
        return { readValue: async () => new DataView(Uint8Array.from(identity).buffer) };
      } };
    },
  };
  return target;
}

function packageFile(tag = 'EPD750ID', identity = full750) {
  const manifest = { manifest: { application: { dat_file: 'app.dat', bin_file: 'app.bin' } } };
  return { name: 'app-ota.zip', arrayBuffer: async () => createZip([
    { name: 'manifest.json', bytes: new TextEncoder().encode(JSON.stringify(manifest)) },
    { name: 'app.dat', bytes: Uint8Array.of(0x12, 15, 0x0a, 9, 0x08, 1, 0x12, 5, 0x08, 0xaa, 1, 0x18, 0x06, 0x10, 0, 0x1a, 0) },
    { name: 'app.bin', bytes: Uint8Array.of(1, 2, 3, ...Buffer.from(tag), ...identity) },
  ]).buffer };
}

async function fixture({ renameResult = 1, confirm = false, handoff = null, interrupt = false,
  identity = full750, firmware = packageFile() } = {}) {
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
  const button = characteristic(3, 0x20, payload => payload[0] === 2 ? renameResult : 1);
  const control = characteristic(1, 0x60);
  const app = peripheral('NRF_EPD_ONE', 'app', [button], identity);
  const boot = peripheral(temporaryName, 'boot', [control, characteristic(2)]);
  const window = { confirm(message) { confirmations.push(message); return confirm; } };
  const context = { window, TextEncoder, TextDecoder, crypto: {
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
  const f = await fixture();
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.button.writes, [[2, temporaryName.length, ...Buffer.from(temporaryName)], [1]]);
  assert.equal(f.window.getDfuPageState().expectedName, temporaryName);
  assert.match(f.element('dfuPrecheck').textContent, /DFU 应用版本: 0xaa/);
  const cancelled = new Error('chooser cancelled');
  cancelled.name = 'NotFoundError';
  f.picks.push(cancelled, f.boot);
  await f.click('dfuStartButton');
  assert.equal(f.element('dfuPackageFile').disabled, true);
  assert.deepEqual(f.transfers, []);
  await f.click('dfuStartButton');
  assert.deepEqual(f.requests.slice(1).map(request => request.filters), [[{ name: temporaryName }], [{ name: temporaryName }]]);
  assert.deepEqual(f.control.writes, [[2, 12, 0]]);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
  assert.match(f.status(), /Bootloader 已确认/);
  await f.click('dfuVerifyButton');
  assert.match(f.status(), /NRF_EPD_ONE 恢复运行.*0x21/);
});

test('the same name with a different application identity is rejected before switching', async () => {
  const f = await fixture({ handoff: { deviceName: 'NRF_EPD_ONE', deviceId: 'target-other-id' } });
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.deepEqual(f.requests[0].filters, [{ name: f.app.name }]);
  assert.deepEqual(f.button.writes, []);
  assert.match(f.status(), /与主界面记录的设备不同/);
});

test('a declined temporary name offers DfuTarg recovery and requires confirmation before writing', async () => {
  const f = await fixture({ renameResult: 2 });
  f.boot.name = 'DfuTarg';
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  assert.equal(f.window.getDfuPageState().nameConfirmed, false);
  await f.click('dfuStartButton');
  assert.ok(f.requests[1].filters.some(filter => filter.name === 'DfuTarg'));
  assert.match(f.confirmations[0], /确认.*DfuTarg|DfuTarg.*确认/);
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
  f.boot.name = 'DfuTarg';
  f.picks.push(f.app, f.boot);
  await f.click('dfuCompatSwitchButton');
  assert.deepEqual(f.button.writes, [[1]]);
  await f.click('dfuStartButton');
  assert.equal(f.confirmations.length, 1);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
  assert.equal(f.window.getDfuPageState().canVerify, false);
  assert.match(f.status(), /连接实际升级的设备/);
});

test('a confirmed temporary name cannot be replaced by a generic DfuTarg', async () => {
  const f = await fixture({ confirm: true });
  f.boot.name = 'DfuTarg';
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuManualPickButton');
  assert.deepEqual(f.requests[1].filters, [{ name: temporaryName }]);
  assert.match(f.status(), new RegExp(temporaryName));
  assert.deepEqual(f.confirmations, []);
  assert.deepEqual(f.control.writes, []);
  assert.deepEqual(f.transfers, []);
});

test('standalone recovery requires physical confirmation and cannot verify an application identity', async () => {
  const f = await fixture({ confirm: true, firmware: packageFile('EPD420ID', lite420) });
  f.boot.name = 'DfuTarg';
  f.picks.push(f.boot);
  await f.click('dfuManualPickButton');
  assert.match(f.confirmations[0], /4\.2 寸 SSD1619 Lite.*无法读取/);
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
  test(`blocks mismatched DFU package ${packageIdentity} for ${identity} before both switch paths`, async () => {
    const f = await fixture({ identity, firmware: packageFile(tag, packageIdentity), confirm: true });
    f.picks.push(f.app, f.app);
    for (const id of ['dfuSwitchModeButton', 'dfuCompatSwitchButton']) {
      await f.click(id);
      assert.match(f.status(), /固件包与设备型号不匹配/);
    }
    assert.deepEqual(f.button.writes, []);
    assert.equal(f.app.gatt.connected, false);
    assert.equal(f.window.getDfuPageState().hasPendingSession, false);
    assert.deepEqual(f.confirmations, []);
  });
}

test('4.2 package matches the 4.2 application and displays its product', async () => {
  const f = await fixture({ identity: lite420, firmware: packageFile('EPD420ID', lite420) });
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuStartButton');
  assert.match(f.element('dfuPrecheck').textContent, /4\.2 寸 SSD1619 Lite/);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
  assert.equal(f.window.getDfuPageState().canVerify, true);
});

test('4.2 BW recognizes the black/white application and updates it', async () => {
  const f = await fixture({ identity: lite420BW, firmware: packageFile('EPD420BW', lite420BW) });
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuStartButton');
  assert.match(f.element('dfuPrecheck').textContent, /4\.2 寸 SSD1619 Lite 黑白/);
  assert.deepEqual(f.transfers, ['init', 'firmware']);
});

test('legacy application identity requires separate confirmation before any switch write', async () => {
  const f = await fixture({ identity: [0x20] });
  f.picks.push(f.app);
  await f.click('dfuSwitchModeButton');
  assert.match(f.confirmations[0], /型号未上报.*7\.5 寸 UC8179 Full/);
  assert.deepEqual(f.button.writes, []);
  assert.equal(f.app.gatt.connected, false);
});

for (const [tag, identity, message] of [
  ['', full750, /缺少产品标识/],
  ['EPD420ID', full750, /产品标识与能力位不一致/],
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

test('interrupted writes can only resume on the previously validated bootloader', async () => {
  const f = await fixture({ interrupt: true });
  f.picks.push(f.app, f.boot);
  await f.click('dfuSwitchModeButton');
  await f.click('dfuStartButton');
  assert.match(f.status(), /link lost/);
  assert.equal(f.window.getDfuPageState().hasBootloader, true);
  assert.equal(f.element('dfuPackageFile').disabled, true);
  await f.click('dfuStartButton');
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.transfers, ['init', 'firmware', 'init', 'firmware']);
  assert.match(f.status(), /Bootloader 已确认/);
});
