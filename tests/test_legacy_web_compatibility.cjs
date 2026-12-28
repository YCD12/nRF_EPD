const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const root = path.join(__dirname, '..');

function fixture(version = 0x20, choice = 'legacy', options = {}) {
  const events = [], writes = [], logs = [], elements = new Map(), stored = new Map();
  const listeners = new Map();
  let context;
  const run = code => vm.runInContext(code, context);
  const element = id => {
    if (!elements.has(id)) {
      const handlers = new Map();
      elements.set(id, {
        value: id === 'mtusize' ? 244 : 0, style: {}, childNodes: [],
        classList: { toggle() {}, remove() {} },
        addEventListener(type, callback, flags) {
          if (!handlers.has(type)) handlers.set(type, []);
          handlers.get(type).push({ callback, once: flags?.once });
        },
        showModal() {
          events.push({ type: 'dialog' });
          queueMicrotask(() => {
            this.returnValue = choice;
            const active = handlers.get('close') || [];
            handlers.set('close', active.filter(handler => !handler.once));
            for (const handler of active) handler.callback();
          });
        },
      });
    }
    return elements.get(id);
  };
  const characteristic = {
    addEventListener() {},
    async startNotifications() { events.push({ type: 'notifications' }); },
    async writeValueWithResponse(data) {
      writes.push(Array.from(data));
      if (data[0] === 0x95 && options.probe)
        run(`handleNotify(new DataView(Uint8Array.of(0xaf, ${data[1]}, 1,0,0,0,128,0,0,0,46,255${data[2] === 1 ? ',1,2,3,4,5,6,7,8' : ''}).buffer))`);
      if (data[0] === 1 && data.length === 3)
        run(`handleNotify(new DataView(Uint8Array.of(0xA6, ${data[2]}, 0, 244, 0).buffer))`);
    },
  };
  const device = {
    name: 'NRF_EPD_COMPAT',
    id: 'app-id',
    addEventListener(type, callback) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(callback);
    },
    removeEventListener(type, callback) { listeners.get(type)?.delete(callback); },
    gatt: {
      connected: true,
      disconnect() {
        events.push({ type: 'disconnect' });
        if (options.disconnectThrows) throw new Error('disconnect failed');
        if (options.disconnectStaysConnected) return;
        this.connected = false;
        if (options.emitDisconnect) {
          run('disconnect()');
          for (const callback of listeners.get('gattserverdisconnected') || []) callback();
        }
      },
      async getPrimaryService() {
        return { async getCharacteristic(uuid) {
          if (!uuid.includes('0003-')) return characteristic;
          return { async readValue() {
            events.push({ type: 'version' });
            if (options.versionError) throw new Error('version unavailable');
            return new DataView(Uint8Array.from(options.identityBytes || [version]).buffer);
          } };
        } };
      },
    },
  };
  const location = { pathname: '/console/index.html' };
  Object.defineProperty(location, 'href', {
    get() { return events.findLast(event => event.type === 'navigate')?.page; },
    set(page) {
      events.push({ type: 'navigate', page, connected: device.gatt.connected,
        clean: run('gattServer === null && epdCharacteristic === null') });
    },
  });
  context = vm.createContext({
    console: { log() {}, error() {} }, Uint8Array, DataView, TextDecoder,
    URL, URLSearchParams, Date, Promise,
    setTimeout(callback, delay) { return setTimeout(callback, delay < 1000 ? 0 : delay); },
    clearTimeout,
    window: { location },
    sessionStorage: { setItem(key, value) { stored.set(key, value); } },
    document: { body: {}, getElementById: element, querySelectorAll: () => [] },
    device,
    record: message => logs.push(message),
  });
  if (options.installer) context.window.ExternalResourceInstaller = {
    controls() {}, busy() { return false; }, disconnect() {}, notification() { return false; },
    bind(target) {
      assert.equal(target, characteristic);
      events.push({ type: 'resource-bind' });
    },
    async refresh(owner) {
      assert.equal(owner, run('DeviceOperations.current'));
      events.push({ type: 'resource-refresh', commands: writes.map(packet => packet[0]) });
    },
  };
  let source = fs.readFileSync(path.join(root, 'html/js/main.js'), 'utf8');
  if (options.newWebMinVersion !== undefined) {
    const declaration = /\bconst NEW_WEB_MIN_FIRMWARE_VERSION\s*=\s*0x[0-9a-f]+\s*;/i;
    assert.match(source, declaration);
    source = source.replace(declaration,
      `const NEW_WEB_MIN_FIRMWARE_VERSION = 0x${options.newWebMinVersion.toString(16)};`);
  }
  vm.runInContext(source, context);
  run('bleDevice = device; addLog = record;');
  return { run, events, writes, logs, elements, stored, device, location };
}

function assertNoInitialization(state) {
  assert.deepEqual(state.writes, []);
  assert.equal(state.events.some(event => event.type === 'notifications'), false);
  assert.equal(state.run('isConnecting'), false);
  assert.equal(state.run('DeviceOperations.current'), null);
}

test('incompatible capability generation or truncated identity never starts notifications or INIT', async () => {
  for (const identityBytes of [[0x21,2,3,0x7e],[0x21,1],[0x21,1,3]]) {
    const state=fixture(0x21,'cancel',{identityBytes});
    await state.run('connect()');
    assertNoInitialization(state);
    assert.equal(state.device.gatt.connected,false);
    assert(state.logs.some(line=>line.includes('不兼容')));
  }
});

test('4-byte full identity retains resource initialization on the shared page', async () => {
  const state=fixture(0x21,'cancel',{identityBytes:[0x21,1,0xff,0x10],installer:true});
  await state.run('connect()');
  assert.equal(state.device.gatt.connected,true);
  assert.equal(state.elements.get('firmwareProfile').innerText,'Full 完整版');
  assert(state.writes.some(packet => packet[0] === 1));
  assert(state.events.some(event=>event.type==='resource-bind'));
  assert(state.events.some(event=>event.type==='resource-refresh'));
});

test('Full on-demand panel skips connection INIT while keeping resource discovery', async () => {
  const state=fixture(0x21,'cancel',{identityBytes:[0x21,1,0xff,0x10,0xff,0x10],installer:true});
  await state.run('connect()');
  assert.equal(state.device.gatt.connected,true);
  assert(state.events.some(event=>event.type==='notifications'));
  assert(state.events.some(event=>event.type==='resource-refresh'));
  assert(!state.writes.some(packet => packet[0] === 1));
});

test('4-byte lite identity skips panel INIT/full queries and loads its own settings without syncing time', async () => {
  const state=fixture(0x21,'cancel',{identityBytes:[0x21,1,3,0x7e],installer:true});
  state.run(`globalThis.liteLoads=[];
    loadBroadcastSettings=async()=>{liteLoads.push('broadcast');};
    loadHolidayStatus=async()=>{liteLoads.push('holiday');};`);
  await state.run('connect()');
  assert.equal(state.device.gatt.connected,true);
  assert.equal(state.elements.get('firmwareProfile').innerText,'Lite 精简版');
  assert.deepEqual(Array.from(state.run('liteLoads')),['broadcast','holiday']);
  assert(!state.events.some(event=>event.type==='resource-bind'||event.type==='resource-refresh'));
  assert.deepEqual(state.writes.map(packet=>packet[0]),[0x27]);
});

for (const extended of [false, true]) test('normal Lite only reads clock, hardware ID = ' + extended, async () => {
  const state = fixture(0x21, 'cancel', {identityBytes:[0x21,1,3,0x7e,255,extended ? 160 : 32], probe:true});
  state.run(`document.body.classList = {contains: () => false};
    globalThis.performance = {now: () => 0};
    globalThis.saved = null;
    window.localStorage = {getItem: () => null, setItem: (k,v) => {saved = JSON.parse(v);}};
    loadBroadcastSettings = loadHolidayStatus = async () => {};`);
  state.run(fs.readFileSync(path.join(root,'html/js/clock_drift.js'), 'utf8'));
  await state.run('connect()');
  assert.deepEqual(state.writes.map(packet => packet[0]), [0x27,0x95,0x95,0x95,0x95,0x95]);
  assert.equal(state.run('saved.total.ppmApplied'), -210);
  assert.equal(state.run('saved.total.uptime.samples'), 5);
  assert.equal(state.run('saved.hardwareId'), extended ? '0807060504030201' : undefined);
});

test('manual trim requires debug and capability, validates signed ppm and confirms readback', async () => {
  const state = fixture(0x21);
  const run = state.run;
  run(`globalThis.debug = false;
    document.body.classList = {contains: name => debug && name === 'debug-mode'};
    globalThis.requests = [];
    globalThis.owner = { generation: connectionGeneration, characteristic: epdCharacteristic };
    DeviceOperations.current = owner;
    globalThis.live = -298;
    broadcastRequest = async (op, payload, operation, timeout, record) => {
      requests.push([op,record,...payload]);
      if (op) live = (payload[0] | payload[1] << 8) << 16 >> 16;
      return Uint8Array.of(0xad,op,record,1,0,live & 255,live >> 8,214,254);
    };`);
  await assert.rejects(run('requestClockTrim(owner, -350)'));
  run('debug = true');
  await assert.rejects(run('requestClockTrim(owner, -350)'));
  run('clockTrimSupported = true');
  for (const invalid of [2001,-2001,1.5,NaN])
    await assert.rejects(run(`requestClockTrim(owner, ${invalid})`));
  assert.equal(run('requests.length'), 0);
  assert.equal((await run('requestClockTrim(owner, -350)')).value, -350);
  assert.equal((await run('requestClockTrim(owner)')).factory, -298);
  assert.equal(run('JSON.stringify(requests)'), '[[1,8,162,254],[0,8]]');
  run('broadcastRequest = async () => new Uint8Array(9)');
  await assert.rejects(run('requestClockTrim(owner, 1)'), /异常/);
});

test('Lite connects and discovers timed TODO when a full refresh delays setup replies', async () => {
  const state = fixture(0x21, 'cancel', { identityBytes: [0x21, 1, 3, 0x7e] });
  state.run(`globalThis.setupDeadlines = [];
    let releaseReply;
    const send = write, wait = withTimeout;
    write = async (cmd, payload, ...args) => {
      const sent = await send(cmd, payload, ...args);
      if (cmd === 0x27 && payload[0] === 0 && (payload[1] === 2 || payload[1] === 3)) {
        const record = payload[1], reply = new Uint8Array(record === 2 ? 16 : 20);
        reply.set([0xad, 0, record, payload[3], 0]);
        if (record === 3) reply[19] = 4;
        releaseReply = () => handleNotify(new DataView(reply.buffer));
      }
      return sent;
    };
    withTimeout = async (promise, ms, description) => {
      if (!releaseReply) return wait(promise, ms, description);
      setupDeadlines.push(ms);
      if (ms < 31000) throw new Error(description);
      const deliver = releaseReply;
      releaseReply = null;
      deliver();
      return promise;
    };`);
  await state.run('connect()');
  assert.equal(state.device.gatt.connected, true);
  assert.equal(state.run('deviceSupportsLiteTimedTodo()'), true);
  assert.deepEqual(Array.from(state.run('setupDeadlines')), [45000, 45000]);
});

for (const version of [0x00, 0x19, 0x20]) {
  test(`firmware 0x${version.toString(16)} opens the old page without explicitly disconnecting`, async () => {
    const state = fixture(version);
    await state.run('connect()');
    assertNoInitialization(state);
    assert.deepEqual(state.events.map(event => event.type), ['version', 'dialog', 'navigate']);
    assert.deepEqual(state.events.at(-1), {
      type: 'navigate', page: 'legacy/index.html', connected: true, clean: false,
    });
    assert.match(state.elements.get('legacyFirmwareMessage').textContent, /0x21/);
    assert.equal(state.stored.size, 0);
  });
}

test('changing the shared page boundary updates legacy routing and its dialog message', async () => {
  const state = fixture(0x23, 'legacy', { newWebMinVersion: 0x24 });
  await state.run('connect()');
  assertNoInitialization(state);
  assert.equal(state.location.href, 'legacy/index.html');
  assert.match(state.elements.get('legacyFirmwareMessage').textContent, /0x24/);
  assert.equal(state.events.some(event => event.type === 'disconnect'), false);
});

test('the changed page boundary permits its exact version without changing protocol opcodes', async () => {
  const state = fixture(0x24, 'legacy', { newWebMinVersion: 0x24 });
  await state.run('connect()');
  assert.equal(state.events.some(event => event.type === 'dialog'), false);
  assert.equal(state.device.gatt.connected, true);
  assert.deepEqual(state.writes.map(packet => packet[0]), [1]);
  assert.equal(state.run('EpdCmd.SET_MODE'), 0x22);
  assert.equal(state.location.href, undefined);
});

test('upgrade choice disconnects the legacy application and hands off its identity', async () => {
  const state = fixture(0x20, 'upgrade', { emitDisconnect: true });
  await state.run('connect()');
  assertNoInitialization(state);
  assert.deepEqual(state.events.map(event => event.type), ['version', 'dialog', 'disconnect', 'navigate']);
  assert.deepEqual(state.events.at(-1), { type: 'navigate', page: 'dfu.html', connected: false, clean: true });
  const handoff = JSON.parse(state.stored.get('epd_dfu_page_handoff'));
  assert.equal(handoff.deviceName, state.device.name);
  assert.equal(handoff.deviceId, state.device.id);
  assert.equal(handoff.disconnectedBeforeNavigate, true);
});

for (const choice of ['cancel', '']) {
  test(`closing the old-firmware dialog with ${JSON.stringify(choice)} disconnects without navigation`, async () => {
    const state = fixture(0x20, choice);
    await state.run('connect()');
    assertNoInitialization(state);
    assert.equal(state.device.gatt.connected, false);
    assert.equal(state.location.href, undefined);
  });
}

test('unreadable firmware does not open a legacy prompt or send commands', async () => {
  const state = fixture(0x20, 'legacy', { versionError: true });
  await state.run('connect()');
  assertNoInitialization(state);
  assert.equal(state.events.some(event => event.type === 'dialog'), false);
  assert.equal(state.location.href, undefined);
  assert.equal(state.device.gatt.connected, false);
  assert.ok(state.logs.some(message => message.includes('无法读取固件版本')));
});

for (const version of [0x21, 0x22, 0x31, 0x32, 0x36, 0x37, 0x38]) {
  test(`firmware 0x${version.toString(16)} initializes without legacy navigation`, async () => {
    const state = fixture(version);
    await state.run('connect()');
    assert.equal(state.events.some(event => event.type === 'dialog'), false);
    assert.equal(state.events.some(event => event.type === 'notifications'), true);
    assert.deepEqual(state.writes.map(packet => packet[0]), [1]);
    assert.equal(state.writes[0].length, 3);
    assert.equal(state.device.gatt.connected, true);
    assert.equal(state.location.href, undefined);
    assert.equal(state.run('isConnecting'), false);
    assert.equal(state.run('DeviceOperations.current'), null);
  });
}

for (const mode of ['disconnectThrows', 'disconnectStaysConnected']) {
  test(`DFU navigation keeps the current page if Bluetooth cannot disconnect (${mode})`, async () => {
    const state = fixture(0x20, 'upgrade', { [mode]: true });
    assert.equal(await state.run('openDfuPage()'), false);
    assert.equal(state.location.href, undefined);
    assert.equal(state.events.some(event => event.type === 'disconnect'), true);
    assert.equal(state.stored.size, 0);
    assert.equal(state.run('internalDisconnectInProgress'), false);
    assert.match(state.elements.get('toast').innerText, /蓝牙断开失败/);
  });
}

test('the upgrade entry can open the standalone page without an active connection', async () => {
  const state = fixture(0x40);
  state.run('bleDevice = null');
  assert.equal(await state.run('openDfuPage()'), true);
  assert.equal(state.location.href, 'dfu.html');
  assert.equal(state.events.some(event => event.type === 'disconnect'), false);
});

test('a disconnected cached device does not pin the target on the upgrade page', async () => {
  const state = fixture(0x40);
  state.device.gatt.connected = false;
  assert.equal(await state.run('openDfuPage()'), true);
  const handoff = JSON.parse(state.stored.get('epd_dfu_page_handoff'));
  assert.equal(handoff.hadConnectedDevice, false);
  assert.equal(handoff.deviceId, '');
  assert.equal(handoff.deviceName, '');
});

test('connection and operation state updates gate the upgrade button', () => {
  const state = fixture(0x40);
  for (const [setup, disabled] of [
    ['gattServer = null; isConnecting = false; DeviceOperations.current = null;', false],
    ['gattServer = device.gatt; isConnecting = false; DeviceOperations.current = null;', false],
    ['gattServer = device.gatt; isConnecting = true; DeviceOperations.current = null;', true],
    ['gattServer = device.gatt; isConnecting = false; DeviceOperations.current = {kind: "control"};', true],
  ]) {
    state.run(setup + 'updateButtonStatus();');
    assert.equal(state.elements.get('openDfuPageButton').disabled, disabled);
  }
});

test('the home page offers an upgrade while the legacy page remains the default for old firmware', () => {
  const html = fs.readFileSync(path.join(root, 'html/index.html'), 'utf8');
  const firstScript = html.match(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>/)?.[0];
  assert.match(firstScript, /\bsrc="js\/main\.js(?:\?|\")/);
  assert.match(firstScript, /\sdefer(?:[\s=>])/);
  const header = html.match(/<button\b[^>]*\bid="openDfuPageButton"[^>]*>[\s\S]*?<\/button>/)?.[0];
  assert.match(header, />固件升级</);
  const dialog = html.match(/<dialog\b[^>]*\bid="legacyFirmwareDialog"[^>]*>([\s\S]*?)<\/dialog>/)?.[1];
  const legacy = dialog.match(/<button\b[^>]*\bvalue="legacy"[^>]*>/)?.[0];
  const upgrade = dialog.match(/<button\b[^>]*\bvalue="upgrade"[^>]*>[\s\S]*?<\/button>/)?.[0];
  assert.match(legacy, /\bclass="[^"]*\bprimary\b/);
  assert.match(legacy, /\sautofocus(?:[\s=>])/);
  assert.match(upgrade, />升级设备</);
  assert.match(upgrade, /\btype="submit"/);
  assert.doesNotMatch(upgrade, /\sdisabled(?:[\s=>])/);
  const css = fs.readFileSync(path.join(root, 'html/css/main.css'), 'utf8');
  assert.doesNotMatch(css, /#openDfuPageButton\s*\{[^}]*display\s*:\s*none/);
});

test('opening the upgrade page directly loads the DFU runtime and guided steps', () => {
  const html = fs.readFileSync(path.join(root, 'html/dfu.html'), 'utf8');
  assert.match(html, /<main id="dfuWorkbench" class="main dfu-page">/);
  assert.match(html, /<script defer src="js\/dfu\.js\?v=[0-9a-z]+"><\/script>/);
  assert.match(html, /<script defer src="js\/dfu_page\.js\?v=[0-9a-z]+"><\/script>/);
  assert.match(html, /id="dfuTargetName"/);
  assert.match(html, /id="dfuVerifyButton"/);
});

for (const version of [0x21, 0x22, 0x33, 0x34, 0x38]) {
  test(`supported firmware 0x${version.toString(16)} initializes resources after INIT without syncing time`, async () => {
    const state = fixture(version, 'legacy', { installer: true });
    await state.run('connect()');
    assert.deepEqual(state.writes.map(packet => packet[0]), [1]);
    assert.equal(state.device.gatt.connected, true);
    assert.equal(state.location.href, undefined);
    const resourceEvents = state.events.filter(event => event.type.startsWith('resource-'));
    assert.deepEqual(resourceEvents, [
      { type: 'resource-bind' },
      { type: 'resource-refresh', commands: [1] },
    ]);
  });
}

test('legacy navigation never calls the device disconnect method', async () => {
  const state = fixture(0x20, 'legacy', { disconnectThrows: true });
  await assert.doesNotReject(state.run('connect()'));
  assertNoInitialization(state);
  assert.equal(state.location.href, 'legacy/index.html');
  assert.equal(state.events.some(event => event.type === 'disconnect'), false);
  assert.equal(state.stored.size, 0);
});

test('connect handles a cancellation disconnect exception without navigating or rejecting its promise', async () => {
  const state = fixture(0x20, 'cancel', { disconnectThrows: true });
  await assert.doesNotReject(state.run('connect()'));
  assertNoInitialization(state);
  assert.equal(state.device.gatt.connected, true);
  assert.equal(state.location.href, undefined);
  assert.ok(state.logs.some(message => message.includes('disconnect failed')));
});

test('legacy page and its runtime assets are self-contained in the legacy directory', () => {
  const entry = path.join(root, 'html/legacy/index.html');
  const legacyRoot = path.dirname(entry);
  const html = fs.readFileSync(entry, 'utf8');
  const assets = [...html.matchAll(/<(?:script|link|img)\b[^>]*\b(?:src|href)=["']([^"']+)["']/gi)]
    .map(match => match[1].split(/[?#]/)[0]);
  assert.ok(assets.some(asset => asset === 'js/main.js'));
  const checked = new Set();
  function checkAsset(asset, owner = entry) {
    assert.ok(asset && !/^(?:[a-z][a-z\d+.-]*:|[\\/])/i.test(asset), `resource must be local: ${asset}`);
    const filename = path.resolve(path.dirname(owner), decodeURIComponent(asset));
    const relative = path.relative(legacyRoot, filename);
    assert.ok(!relative.startsWith('..') && !path.isAbsolute(relative), `resource leaves legacy: ${asset}`);
    assert.ok(fs.statSync(filename).isFile(), `missing resource: ${asset}`);
    const realRelative = path.relative(legacyRoot, fs.realpathSync(filename));
    assert.ok(!realRelative.startsWith('..') && !path.isAbsolute(realRelative), `resource resolves outside legacy: ${asset}`);
    if (checked.has(filename)) return;
    checked.add(filename);
    if (filename.endsWith('.css')) {
      const css = fs.readFileSync(filename, 'utf8');
      for (const match of css.matchAll(/url\(\s*['"]?([^'"\s)]+)['"]?\s*\)|@import\s+['"]([^'"]+)['"]/gi)) {
        const reference = match[1] || match[2];
        if (!reference.startsWith('data:')) checkAsset(reference.split(/[?#]/)[0], filename);
      }
    }
  }
  for (const asset of assets) checkAsset(asset);
  const current = fs.readFileSync(path.join(root, 'html/index.html'), 'utf8');
  assert.match(current, /<dialog[^>]*id="legacyFirmwareDialog"/);
  assert.match(current, /<form[^>]*method="dialog"/);
  for (const choice of ['upgrade', 'legacy', 'cancel']) assert.match(current, new RegExp(`value="${choice}"`));
});
