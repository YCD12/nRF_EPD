const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function setup() {
  const elements = new Map();
  const logs = [];
  const context = vm.createContext({
    console: { log() {}, error() {} }, Uint8Array, DataView, TextDecoder,
    URL, URLSearchParams,
    setTimeout, clearTimeout, Date, Promise,
    window: {},
    document: {
      body: {}, querySelectorAll: () => [],
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, {
          value: id === 'mtusize' ? 244 : 0, style: {}, childNodes: [],
          classList: { toggle() {}, remove() {} },
        });
        return elements.get(id);
      },
    },
  });
  for (const file of ['main.js', 'ble_transfer.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../html/js', file), 'utf8'), context);
  }
  context.record = message => logs.push(message);
  vm.runInContext('addLog = record; gattServer = {connected: true}; epdCharacteristic = {};', context);
  return { context, elements, logs, run: code => vm.runInContext(code, context) };
}

for (const withResponse of [true, false]) {
  test('hung ordinary GATT write retires link, queue and owner, response=' + withResponse, async () => {
    const { run, context } = setup();
    const timers = new Map();
    context.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
    context.clearTimeout = fn => timers.delete(fn);
    context.confirm = () => true;
    run(`appVersion = 0x21; bleDevice = {gatt:gattServer};
      let writes = 0, drops = 0, release;
      gattServer.disconnect = () => { ++drops; };
      epdCharacteristic.writeValueWithResponse = epdCharacteristic.writeValueWithoutResponse =
        () => { ++writes; return new Promise(resolve => {release = resolve;}); };`);
    const task = run(withResponse ? 'clearScreen()' :
      'runDeviceOperation("control", owner => write(EpdCmd.CLEAR, null, false, false, true, owner))');
    await new Promise(setImmediate);
    const queued = run('write(EpdCmd.REFRESH, null, true, false, true, DeviceOperations.current)');
    assert.equal(run('writes'), 1);
    assert.deepEqual([...timers.values()], [15000]);
    // A notification does not release the underlying GATT write.
    run('displayWaiter.resolve(true)');
    const expire = timers.keys().next().value;
    expire();
    assert.equal(await task, false);
    assert.equal(await queued, false);
    assert.equal(run('drops === 1 && writes === 1 && !displayWaiter && !DeviceOperations.current'), true);
    assert.equal(timers.size, 0);
    run('gattServer = {connected:true, disconnect(){++drops}}; epdCharacteristic = {writeValueWithResponse: async()=>++writes}; release()');
    expire();
    assert.equal(await run('write(1)'), true);
    assert.equal(run('writes === 2 && drops === 1'), true);
  });
}

test('external disconnect cancels a pending write without waiting for its timer', async () => {
  const { run } = setup();
  const task = run('epdCharacteristic.writeValueWithResponse = () => new Promise(()=>{}); write(1)');
  await new Promise(setImmediate);
  run('disconnect()');
  assert.equal(await task, false);
  assert.equal(run('pendingGattWrites.size'), 0);
});

test('resource write timeout disconnects only its own GATT generation without waiting on the queue', () => {
  const { run } = setup();
  run(`let drops = 0;
    gattServer.disconnect = () => { ++drops; };
    const stalled = gattWriteTail = new Promise(() => {});
    DeviceOperations.begin("resource");
    const oldTimeout = resourceWriteTimeoutHandler();
    connectionGeneration++;
    oldTimeout();`);
  assert.equal(run('drops'), 0);
  run('resourceWriteTimeoutHandler()()');
  assert.equal(run('drops'), 1);
  assert.equal(run('gattServer === null && !DeviceOperations.current && gattWriteTail !== stalled'), true);
});

test('calendar ACK with hung write retires the link and reconnect gets a fresh queue', async () => {
  const { run, context } = setup();
  run(fs.readFileSync(path.join(__dirname, '../html/js/resource_store.js'), 'utf8'));
  let expire;
  context.setTimeout = (fn, ms) => { if (ms === 3000) expire = fn; else assert.equal(ms, 15000); return 1; };
  run(`window.EPDResourceStore = EPDResourceStore;
    appVersion = 0x21;
    deviceCapabilities = 1 << 5;
    deviceCapabilitiesKnown = true;
    let writes = 0, drops = 0;
    gattServer.disconnect = () => { ++drops; resetVariables(); };
    epdCharacteristic.writeValueWithResponse = packet => {
      ++writes;
      calendarReader.receive(Uint8Array.of(0xa7, packet[1], packet[2], 0));
      return new Promise(() => {});
    };`);
  const work = run('readCalendarInventory(DeviceOperations.begin("calendar"))');
  await new Promise(setImmediate);
  assert.equal(run('writes'), 1);
  expire();
  await assert.rejects(work, /超时/);
  assert.equal(run('drops'), 1);
  assert.equal(run('calendarReader'), null);
  assert.equal(run('DeviceOperations.current'), null);
  const next = run(`gattServer = {connected: true};
    epdCharacteristic = {writeValueWithResponse: async () => { ++writes; }};
    appVersion = 0x21;
    deviceCapabilities = 1 << 5;
    deviceCapabilitiesKnown = true;
    write(0x26, [0, 1], true, false)`);
  assert.equal(await next, true);
  assert.equal(run('writes'), 2);
});

function setupTimedImageSend(version = 0x39) {
  const state = setup();
  const { context, elements, run } = state;
  const layers = [];
  const writes = [];
  let now = 1000;
  context.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  context.advanceClock = milliseconds => { now += milliseconds; };
  context.capture = packet => writes.push(Array.from(packet));
  context.completeLayer = async (data, step) => {
    layers.push({ step, data: Array.from(data) });
    now += step === 'bw' ? 1250 : 2500;
  };
  context.processImageData = () => Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
  context.setTimeout = (callback, delay) => {
    const timer = setTimeout(callback, delay);
    if (delay === 5000) timer.unref();
    return timer;
  };
  context.document.getElementById('canvasSize').value = 'test_8_4';
  context.document.getElementById('ditherMode').value = 'threeColor';
  const driver = context.document.getElementById('epddriver');
  driver.value = '03';
  driver.selectedIndex = 0;
  driver.options = [{ getAttribute: name => name === 'data-size' ? 'test_8_4' : 'threeColor' }];
  context.document.getElementById('status').parentElement = { style: {} };
  run(`appVersion = ${version}; bleDevice = {gatt: {connected: true}};
    canvas = {width: 8, height: 4}; ctx = {getImageData: () => ({width: 8, height: 4})};
    cropManager = {isCropMode: () => false}; paintManager = {};
    waitForNegotiatedMtu = async () => { advanceClock(5000); return true; };
    writeImageCRC = async (data, step, owner) => {
      DeviceOperations.assert(owner); await completeLayer(data, step); DeviceOperations.assert(owner);
      return true;
    };
    epdCharacteristic = {writeValueWithResponse: async data => capture(data),
      writeValueWithoutResponse: async data => capture(data)};`);
  return { ...state, layers, writes, advanceClock: context.advanceClock };
}

// Run one CRC layer transfer with a given 确认间隔 (#interleavedcount) input and
// record which block writes used the GATT response fence.
async function runFenceTransfer({ value, missing = false, bytes = 300 } = {}) {
  const { context, run } = setup();
  const writes = [];
  context.recordWrite = (withResponse, data) => writes.push({ withResponse, bytes: Array.from(data) });
  context.setTimeout = (callback, delay) => setTimeout(callback, Math.min(delay, 10));
  if (missing) {
    const originalGetElementById = context.document.getElementById.bind(context.document);
    context.document.getElementById = id => (id === 'interleavedcount' ? undefined : originalGetElementById(id));
  } else {
    context.document.getElementById('interleavedcount').value = value;
  }
  run(`bleDevice = {gatt:{connected:true}}; BleTransfer.logLevel = 0; BleTransfer.BATCH_DELAY_MS = 0;
    document.getElementById('mtusize').value = 20;
    epdCharacteristic = {
      writeValueWithResponse: async data => {
        recordWrite(true, data);
        if (data[0] === EpdCmd.QUERY_STATUS) BleTransfer.handleNotification(Uint8Array.of(
          0xa1, BleTransfer.expectedBlocks, 0, BleTransfer.expectedBlocks, 0, BleTransfer.sessionId, 1));
      },
      writeValueWithoutResponse: async data => recordWrite(false, data),
    };`);
  const ok = await run(`BleTransfer.sendImageWithResume(new Uint8Array(${bytes}), "bw")`);
  const blockWrites = writes.filter(write => write.bytes[0] === run('EpdCmd.WRITE_BLOCK'));
  const responseBlockIds = [];
  let noResponseBlocks = 0;
  for (const write of blockWrites) {
    if (write.withResponse) responseBlockIds.push(write.bytes[1] | (write.bytes[2] << 8));
    else noResponseBlocks++;
  }
  return { ok, totalBlocks: blockWrites.length, responseBlockIds, noResponseBlocks };
}

function expectedResponseBlockIds(totalBlocks, fenceInterval) {
  const ids = [];
  for (let blockId = 0; blockId < totalBlocks; blockId++)
    if ((blockId + 1) % fenceInterval === 0 || blockId === totalBlocks - 1) ids.push(blockId);
  return ids;
}

function setupRestart() {
  const state = setup(), listeners = new Set(), writes = [], toasts = [];
  const device = {name: 'NRF_EPD_test', gatt: {connected: true},
    addEventListener(type, listener) { assert.equal(type, 'gattserverdisconnected'); listeners.add(listener); },
    removeEventListener(type, listener) { assert.equal(type, 'gattserverdisconnected'); listeners.delete(listener); },
  };
  state.context.restartTestDevice = device;
  state.context.captureRestart = data => writes.push(Array.from(data));
  state.context.showToast = message => toasts.push(message);
  state.run(`bleDevice = restartTestDevice; appVersion = 0x40;
    epdCharacteristic = {writeValueWithResponse: async data => captureRestart(data)};`);
  const drop = () => {
    device.gatt.connected = false;
    state.run('disconnect()');
    for (const listener of listeners) listener();
  };
  state.context.dropRestartConnection = drop;
  return {...state, device, listeners, writes, toasts, drop};
}

test('time packets preserve local wall time in whole, half and quarter-hour zones', () => {
  const utc = 1767225300;
  for (const offsetMinutes of [480, 330, 345, -210, -150, 765, 0, -240]) {
    const { context, run } = setup();
    let snapshots = 0;
    context.Date = class extends Date {
      constructor(...args) {
        super(...(args.length ? args : [utc * 1000]));
        if (!args.length) snapshots++;
      }
      getTimezoneOffset() { return -offsetMinutes; }
    };
    const payload = run('buildTimeData(4)');
    const epoch = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false);
    const timezone = payload[4] > 127 ? payload[4] - 256 : payload[4];
    assert.equal(epoch + timezone * 3600, utc + offsetMinutes * 60, `${offsetMinutes} minutes`);
    assert.equal(timezone, Math.trunc(offsetMinutes / 60));
    assert.equal(payload[5], 4);
    assert.equal(snapshots, 1, 'epoch and timezone must come from the same instant');
  }
});

function disconnectFixture() {
  const state = setup();
  const { context, run } = state;
  const writes = [];
  context.navigator = { bluetooth: {} };
  context.capture = data => writes.push(Array.from(data));
  run(`appVersion = 0x21;
    bleDevice = {gatt: gattServer};
    gattServer.disconnect = () => { gattServer.connected = false; disconnect(); };
    epdCharacteristic = { writeValueWithResponse: async data => capture(data) };`);
  function reply(value) {
    context.reply = new TextEncoder().encode('t=' + value);
    run('handleNotify(new DataView(reply.buffer))');
  }
  return { ...state, writes, reply };
}

test('manual disconnect waits for matching device time, ignoring stale INIT replies and double clicks', async () => {
  const { run, writes, reply } = disconnectFixture();
  const pending = run('preConnect()');
  await new Promise(setImmediate);
  assert.equal(await run('preConnect()'), false);
  assert.deepEqual(writes.map(p => p[0]), [0x23]);
  reply(1735689600);
  await new Promise(setImmediate);
  assert.equal(run('bleDevice.gatt.connected'), true);
  const data = new DataView(Uint8Array.from(writes[0]).buffer);
  reply(data.getUint32(1) + data.getInt8(5) * 3600);
  assert.equal(await pending, true);
  assert.equal(run('bleDevice.gatt.connected'), false);
  assert.equal(run('timeWaiter'), null);
});

test('only confirmed mode changes skip sync on disconnect', async () => {
  for (const result of [0, 3]) {
    const { run, writes, reply } = disconnectFixture();
    const mode = run('sendTimeCommand(1, "calendar")');
    await new Promise(setImmediate);
    assert.equal(writes[0][0], 0x22);
    run(`handleNotify(new DataView(Uint8Array.of(0xaa, ${writes[0][2]}, ${result}, 1).buffer))`);
    assert.equal(await mode, result === 0);
    const pending = run('preConnect()');
    await new Promise(setImmediate);
    if (result) reply(run('timeWaiter.expected'));
    assert.equal(await pending, true);
    assert.deepEqual(writes.map(p => p[0]), result ? [0x22, 0x23] : [0x22]);
    assert.equal(run('modeTimeConfirmed'), false);
  }
});

test('missing time confirmation retains connection and a retry cannot disconnect a newer session', async () => {
  const { run, writes } = disconnectFixture();
  run('const normalTimeout = withTimeout; withTimeout = () => Promise.reject(new Error("timeout")); showToast = () => {};');
  assert.equal(await run('preConnect()'), false);
  assert.equal(run('bleDevice.gatt.connected && !timeWaiter && !DeviceOperations.current'), true);
  run('withTimeout = normalTimeout');
  const pending = run('preConnect()');
  await new Promise(setImmediate);
  run('resetVariables(); gattServer = {connected:true}; epdCharacteristic = {};');
  assert.equal(await pending, false);
  assert.equal(run('bleDevice.gatt.connected'), true);
  assert.equal(writes.length, 2);
});

test('disconnect and mode sync use the send instant after waiting in the GATT queue', async () => {
  for (const operation of ['silent', 'mode']) {
    for (const finalOffset of [480, 345, -210]) {
      const { context, run, elements } = setup();
      const writes = [];
      let now = 1767225300123, offsetMinutes = 0, snapshots = 0, release;
      context.Date = class extends Date {
        constructor(...args) {
          super(...(args.length ? args : [now]));
          if (!args.length) snapshots++;
        }
        getTimezoneOffset() { return -offsetMinutes; }
      };
      context.blocked = new Promise(resolve => { release = resolve; });
      context.capture = data => writes.push(Array.from(data));
      elements.set('weekStart', { value: 1 });
      run(`appVersion = 0x3B; gattWriteTail = blocked;
        epdCharacteristic = {writeValueWithResponse: async data => {
          capture(data);
          if (data[0] === EpdCmd.SYNC_TIME_SILENT) timeWaiter.resolve(true);
          if (data[0] === EpdCmd.SET_MODE)
            handleNotify(new DataView(Uint8Array.of(0xaa, data[2], 0, data[1]).buffer));
        }};`);
      const pending = run(operation === 'silent' ? 'syncBeforeDisconnect(null)' : 'sendTimeCommand(4, "test mode")');
      await new Promise(setImmediate);
      assert.equal(writes.length, 0);
      assert.equal(snapshots, 0, 'clock snapshot must wait until the queued operation runs');
      now += 42876;
      offsetMinutes = finalOffset;
      release();
      assert.equal(await pending, true);
      assert.equal(writes.length, 1);
      const packet = Uint8Array.from(writes[0]);
      const timeOffset = operation === 'silent' ? 1 : 4;
      const epoch = new DataView(packet.buffer).getUint32(timeOffset, false);
      const timezoneByte = packet[timeOffset + 4];
      const timezone = timezoneByte > 127 ? timezoneByte - 256 : timezoneByte;
      assert.equal(epoch + timezone * 3600, Math.floor(now / 1000) + finalOffset * 60);
      assert.equal(timezone, Math.trunc(finalOffset / 60));
      assert.equal(snapshots, 1, 'epoch and timezone use one send-time snapshot');
      if (operation === 'mode') {
        assert.equal(packet[1], 4);
        assert.notEqual(packet[2], 0, 'mode acknowledgement token is retained');
        assert.equal(packet[3], 1, 'week-start setting is retained');
      }
    }
  }
});

test('explicit time writes retain their queued payload and stale factories are not evaluated', async () => {
  const { context, run } = setup();
  const writes = [];
  let release;
  context.blocked = new Promise(resolve => { release = resolve; });
  context.capture = data => writes.push(Array.from(data));
  run(`gattWriteTail = blocked;
    epdCharacteristic = {writeValueWithResponse: async data => capture(data)};
    explicitTime = Uint8Array.of(0, 0, 3, 232, 8, 4);`);
  const pending = run('write(EpdCmd.SET_TIME, explicitTime)');
  run('explicitTime.fill(0)');
  release();
  assert.equal(await pending, true);
  assert.deepEqual(writes, [[0x20, 0, 0, 3, 232, 8, 4]]);

  context.blocked = new Promise(resolve => { release = resolve; });
  run('gattWriteTail = blocked;');
  const stale = run('write(EpdCmd.SYNC_TIME_SILENT, () => { throw new Error("stale clock read"); })');
  run('disconnect(); gattServer = {connected: true}; epdCharacteristic = {};');
  release();
  assert.equal(await stale, false);
  assert.equal(writes.length, 1);
});

test('external resource installer stays on the main page', () => {
  const { run } = setup();
  assert.equal(run('typeof openResourcesPage'), 'undefined');
  const html = fs.readFileSync(path.join(__dirname, '../html/index.html'), 'utf8');
  assert.match(html, /id="externalResourceInstall"/);
  assert.doesNotMatch(html, /openResourcesPage/);
});

test('INIT waits for matching device completion before the next GATT write', async () => {
  const { run, context, elements } = setup();
  const writes = [];
  context.capture = data => { writes.push(Array.from(data)); };
  run('appVersion = NEW_WEB_MIN_FIRMWARE_VERSION; epdCharacteristic = {writeValueWithResponse: async data => capture(data)};');
  let completed = false;
  const init = run('write(EpdCmd.INIT, [9])').then(ok => { completed = true; return ok; });
  const next = run('write(EpdCmd.SET_TIME, [1])');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 2), [1, 9]);
  const token = writes[0][2];
  run(`handleNotify(new DataView(Uint8Array.of(0xa6, ${(token + 1) & 255}, 0, 244, 0).buffer))`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false);
  run(`handleNotify(new DataView(Uint8Array.of(0xa6, ${token}, 0, 244, 0).buffer))`);
  assert.equal(await init, true);
  assert.equal(await next, true);
  assert.equal(writes.length, 2);
  assert.equal(elements.get('mtusize').value, 244);
  assert.equal(run('initWaiter'), null);
});

test('INIT handles an early completion, device failure, and disconnect', async () => {
  const { run } = setup();
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION;
    epdCharacteristic = {writeValueWithResponse: async data => {
      handleNotify(new DataView(Uint8Array.of(0xa6, data[2], 0, 244, 0).buffer));
    }};`);
  assert.equal(await run('write(EpdCmd.INIT)'), true);
  run(`epdCharacteristic.writeValueWithResponse = async data => {
    handleNotify(new DataView(Uint8Array.of(0xa6, data[2], 1, 244, 0).buffer));
  };`);
  assert.equal(await run('write(EpdCmd.INIT)'), false);
  run('epdCharacteristic.writeValueWithResponse = async () => {};');
  const pending = run('write(EpdCmd.INIT)');
  await new Promise(resolve => setImmediate(resolve));
  run('resetVariables()');
  assert.equal(await pending, false);
  assert.equal(run('initWaiter'), null);
});

test('driver setup sends a single extended INIT even if the firmware rejects it', async () => {
  const {run, context, logs} = setup();
  const writes = [];
  context.confirm = () => true;
  context.document.getElementById('epdpins').value = '1413060504030207';
  context.document.getElementById('epddriver').value = '07';
  context.capture = bytes => writes.push(Array.from(bytes));
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION;
    epdCharacteristic = {writeValueWithResponse: async data => {
      capture(data);
      handleNotify(new DataView(Uint8Array.of(0xa6, data[2], 1, 244, 0, 1).buffer));
    }};`);
  await run('setDriver()');
  assert.equal(writes.length, 1);
  assert.deepEqual([writes[0][0], writes[0][1], ...writes[0].slice(3)],
                   [1, 7, 20, 19, 6, 5, 4, 3, 2, 7]);
  assert.match(logs.at(-1), /驱动初始化失败/);
});

test('driver setup restores saved pins after legacy 0x21 initialization fails', async () => {
  const {run, context, logs} = setup();
  const writes = [];
  context.confirm = () => true;
  context.document.getElementById('epdpins').value = '1513060504030207';
  context.document.getElementById('epddriver').value = '07';
  context.capture = bytes => writes.push(Array.from(bytes));
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION;
    let saved = Uint8Array.of(20,19,6,5,4,3,2,7,255,18,7,1,0,0);
    readMigrationConfig = async () => saved.slice();
    epdCharacteristic = {writeValueWithResponse: async data => {
      capture(data);
      if (data[0] === EpdCmd.SET_PINS) {
        saved.set(data.slice(1,8), 0);
        saved[10] = data[8];
        return;
      }
      const status = data.length > 3 ? 0 : 1;
      handleNotify(new DataView(Uint8Array.of(0xa6, data[2], status, 244, 0).buffer));
    }};`);
  await run('setDriver()');
  assert.deepEqual(writes.map(packet => packet[0]), [1, 0, 1, 0]);
  assert.equal(writes[1][1], 21);
  assert.equal(writes[3][1], 20);
  assert.match(logs.at(-1), /已恢复原引脚/);
});

test('system restart sends only SYS_RESET, holds the operation until disconnect and allows reconnect', async () => {
  const {run, elements, listeners, writes, toasts, drop} = setupRestart();
  const work = run('restartDevice()');
  await new Promise(setImmediate);
  assert.deepEqual(writes, [[0x91]]);
  assert.equal(run('DeviceOperations.current.kind'), 'restarting');
  assert.equal(elements.get('restartbutton').disabled, true);
  assert.equal(await run('sendTimeCommand(1, "calendar")'), false);
  drop();
  assert.equal(await work, true);
  assert.equal(run('DeviceOperations.current'), null);
  assert.equal(elements.get('restartbutton').disabled, true);
  assert.equal(elements.get('reconnectbutton').disabled, false);
  assert.equal(listeners.size, 0);
  assert.match(toasts.at(-1), /已断开.*重连/);
});

test('restart tolerates disconnect before GATT acknowledgement without claiming confirmed reboot', async () => {
  const {run, writes, logs, listeners} = setupRestart();
  run(`epdCharacteristic.writeValueWithResponse = async data => {
    captureRestart(data); dropRestartConnection(); throw new Error('GATT disconnected');
  };`);
  assert.equal(await run('restartDevice()'), true);
  assert.deepEqual(writes, [[0x91]]);
  assert.equal(listeners.size, 0);
  assert.ok(logs.some(message => /已断开.*重连/.test(message)));
  assert.ok(!logs.some(message => /重启成功|重启完成|重启指令发送失败/.test(message)));
});

test('restart reports accepted command without inventing a reboot when the device stays connected', async () => {
  const {run, context, logs, listeners} = setupRestart();
  context.setTimeout = (callback, delay) => setTimeout(callback, delay === 5000 ? 0 : delay);
  assert.equal(await run('restartDevice()'), true);
  assert.equal(run('gattServer.connected'), true);
  assert.equal(run('DeviceOperations.current'), null);
  assert.equal(listeners.size, 0);
  assert.ok(logs.some(message => /指令已发送.*尚未检测到断连/.test(message)));
  assert.ok(!logs.some(message => /重启成功|重启完成/.test(message)));
});

test('restart transport failure releases the operation and reports failure while still connected', async () => {
  const {run, context, logs, listeners} = setupRestart();
  context.setTimeout = (callback, delay) => setTimeout(callback, delay === 5000 ? 0 : delay);
  run('epdCharacteristic.writeValueWithResponse = async () => { throw new Error("radio error"); };');
  assert.equal(await run('restartDevice()'), false);
  assert.equal(run('DeviceOperations.current'), null);
  assert.equal(run('gattServer.connected'), true);
  assert.equal(listeners.size, 0);
  assert.ok(logs.some(message => /重启指令发送失败/.test(message)));
});

test('restart is blocked offline or during resource updates without writing a reset command', async () => {
  const {run, writes, listeners, elements} = setupRestart();
  run('globalThis.resourceOwner = DeviceOperations.begin("resources")');
  assert.equal(elements.get('restartbutton').disabled, true);
  assert.equal(await run('restartDevice()'), false);
  assert.equal(run('DeviceOperations.current === resourceOwner'), true);
  run('DeviceOperations.end(resourceOwner); gattServer.connected = false; restartTestDevice.gatt.connected = false; updateButtonStatus()');
  assert.equal(await run('restartDevice()'), false);
  assert.equal(elements.get('restartbutton').disabled, true);
  assert.equal(listeners.size, 0);
  assert.deepEqual(writes, []);
});

test('a late restart result cannot notify or unlock a replacement connection', async () => {
  const {run, context, drop, toasts, listeners} = setupRestart();
  let release;
  context.delayedRestartWrite = () => new Promise(resolve => { release = resolve; });
  run('epdCharacteristic.writeValueWithResponse = delayedRestartWrite');
  const work = run('restartDevice()');
  await new Promise(setImmediate);
  drop();
  run(`gattServer = {connected:true}; epdCharacteristic = {};
    bleDevice = {gatt:{connected:true}}; globalThis.newOwner = DeviceOperations.begin('resources');`);
  release();
  assert.equal(await work, false);
  assert.equal(run('DeviceOperations.current === newOwner'), true);
  assert.equal(toasts.length, 0);
  assert.equal(listeners.size, 0);
  run('DeviceOperations.end(newOwner)');
});

test('display operation waits for matching completion, rejects BUSY, and cancels on disconnect', async () => {
  const { run, context } = setup();
  const packets = [];
  context.capture = data => packets.push(Array.from(data));
  run(`appVersion = 0x39; epdCharacteristic = {writeValueWithResponse: async data => capture(data)};`);
  const work = run('runDeviceOperation("image", owner => write(EpdCmd.REFRESH, null, true, false, true, owner))');
  await new Promise(setImmediate);
  const token = packets[0][2];
  assert.equal(run('DeviceOperations.current.kind'), 'image');
  for (const reply of [[0xab, token + 1, 0, 3], [0xab, token, 0, 2], [0xab, token, 0]]) {
    run(`handleNotify(new DataView(Uint8Array.of(${reply}).buffer))`);
    assert.equal(run('DeviceOperations.current.kind'), 'image');
  }
  assert.equal(await run('sendTimeCommand(1, "calendar")'), false);
  run(`handleNotify(new DataView(Uint8Array.of(0xab, ${token}, 0, 3).buffer))`);
  assert.equal(await work, true);
  assert.equal(run('DeviceOperations.current'), null);
  run(`epdCharacteristic.writeValueWithResponse = async data => {
    capture(data); handleNotify(new DataView(Uint8Array.of(0xab, data[2], 2, data[0]).buffer));
  };`);
  assert.equal(await run('write(EpdCmd.CLEAR)'), false);
  assert.equal(packets.at(-1)[1], 1); // Preserve the legacy refresh=true default.
  run('epdCharacteristic.writeValueWithResponse = async () => {};');
  const pending = run('write(EpdCmd.CLEAR, [0])');
  await new Promise(setImmediate);
  run('resetVariables()');
  assert.equal(await pending, false);
  assert.equal(run('displayWaiter'), null);
});

test('image transfer reports the combined CRC time before refresh completion and excludes preparation', async () => {
  const { run, elements, logs, layers, writes, advanceClock } = setupTimedImageSend();
  let completed = false;
  const work = run('sendimg()').then(result => { completed = true; return result; });
  await new Promise(setImmediate);

  assert.deepEqual(layers, [
    { step: 'bw', data: [1, 2, 3, 4] },
    { step: 'red', data: [5, 6, 7, 8] },
  ]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], run('EpdCmd.REFRESH'));
  assert.equal(completed, false);
  assert.equal(run('DeviceOperations.current.kind'), 'image');
  const transferMessage = '传图完成！传图耗时: 3.750s，等待屏幕刷新…';
  assert.equal(elements.get('status').innerHTML, transferMessage);
  assert.equal(logs.filter(message => message === transferMessage).length, 1);
  assert.equal(logs.some(message => message.includes('图片刷新完成')), false);

  // A global progress timer changing during refresh cannot alter this operation's total.
  run('startTime = 0');
  advanceClock(9000);
  run(`handleNotify(new DataView(Uint8Array.of(0xab, ${writes[0][2]}, 0, 3).buffer))`);
  await work;
  assert.equal(completed, true);
  assert.equal(run('DeviceOperations.current'), null);
  const completion = '图片刷新完成！传图耗时: 3.750s · 刷新耗时: 9.000s · 总耗时: 17.750s';
  assert.equal(elements.get('status').innerHTML, completion);
  assert.ok(logs.includes(completion));
});

test('minimum supported firmware confirms refresh completion before reporting image success', async () => {
  const { run, elements, logs, writes } = setupTimedImageSend(0x21);
  const work = run('sendimg()');
  await new Promise(setImmediate);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 3);
  assert.equal(run('DeviceOperations.current.kind'), 'image');
  assert.equal(logs.some(message => message.includes('图片刷新完成')), false);
  run(`handleNotify(new DataView(Uint8Array.of(0xab, ${writes[0][2]}, 0, 3).buffer))`);
  await work;
  assert.equal(run('DeviceOperations.current'), null);
  assert.match(elements.get('status').innerHTML, /图片刷新完成.*传图耗时: 3\.750s/);
});

test('failed refresh preserves the completed transfer duration and releases the operation', async () => {
  const { run, logs, writes, advanceClock } = setupTimedImageSend();
  const work = run('sendimg()');
  await new Promise(setImmediate);
  advanceClock(4000);
  run(`handleNotify(new DataView(Uint8Array.of(0xab, ${writes[0][2]}, 2, 3).buffer))`);
  await work;
  assert.ok(logs.includes('传图完成！传图耗时: 3.750s，等待屏幕刷新…'));
  assert.ok(logs.some(message => message.includes('刷新指令发送失败') && message.includes('重新发送完整图片')));
  assert.equal(logs.some(message => message.includes('图片刷新完成')), false);
  assert.equal(run('DeviceOperations.current'), null);
});

test('confirmed image refresh sends exactly one payload-less SLEEP after the completion result', async () => {
  const { run, writes, logs, elements } = setupTimedImageSend();
  const work = run('sendimg()');
  await new Promise(setImmediate);
  assert.deepEqual(writes.map(packet => packet[0]), [0x03], 'no SLEEP before refresh confirmation');
  assert.equal(logs.some(message => message.includes('图片刷新完成')), false);
  run(`handleNotify(new DataView(Uint8Array.of(0xab, ${writes[0][2]}, 0, 3).buffer))`);
  await work;
  assert.deepEqual(writes.map(packet => packet[0]), [0x03, 0x04]);
  assert.deepEqual(writes[1], [0x04], 'SLEEP is a single command byte and waits for no response');
  assert.ok(logs.some(message => /图片刷新完成.*总耗时/.test(message)));
  assert.match(elements.get('status').innerHTML, /图片刷新完成.*总耗时/);
  assert.equal(run('DeviceOperations.current'), null);
});

test('a failed refresh result never sends SLEEP', async () => {
  const { run, writes, logs } = setupTimedImageSend();
  const work = run('sendimg()');
  await new Promise(setImmediate);
  run(`handleNotify(new DataView(Uint8Array.of(0xab, ${writes[0][2]}, 2, 3).buffer))`);
  await work;
  assert.deepEqual(writes.map(packet => packet[0]), [0x03], 'failed refresh must not be followed by SLEEP');
  assert.ok(logs.some(message => message.includes('刷新指令发送失败')));
  assert.equal(logs.some(message => message.includes('睡眠')), false);
});

test('a failed SLEEP write is logged but keeps the confirmed image completion result', async () => {
  const { run, context, writes, logs, elements } = setupTimedImageSend();
  const sleepAttempts = [];
  context.recordSleepAttempt = data => sleepAttempts.push(Array.from(data));
  run(`epdCharacteristic.writeValueWithoutResponse = async data => {
      recordSleepAttempt(data); throw new Error('sleep rejected');
    };`);
  const work = run('sendimg()');
  await new Promise(setImmediate);
  run(`handleNotify(new DataView(Uint8Array.of(0xab, ${writes[0][2]}, 0, 3).buffer))`);
  await work;
  assert.deepEqual(sleepAttempts, [[0x04]], 'SLEEP is attempted over the no-response path');
  assert.deepEqual(writes.map(packet => packet[0]), [0x03]);
  assert.ok(logs.some(message => message.includes('面板睡眠指令发送失败')));
  assert.match(elements.get('status').innerHTML, /图片刷新完成.*总耗时/);
  assert.equal(run('DeviceOperations.current'), null);
});

test('a disconnect during refresh confirmation never sends SLEEP', async () => {
  const { run, writes } = setupTimedImageSend();
  const work = run('sendimg()');
  await new Promise(setImmediate);
  assert.deepEqual(writes.map(packet => packet[0]), [0x03]);
  run('resetVariables()');
  assert.equal(await work, false);
  assert.deepEqual(writes.map(packet => packet[0]), [0x03], 'disconnect must not be followed by SLEEP');
});

test('old firmware completes without waiting for a refresh result and never sends SLEEP', async () => {
  const { run, writes, logs } = setupTimedImageSend(0x20);
  await run('sendimg()');
  assert.deepEqual(writes.map(packet => packet[0]), [0x05], 'legacy REFRESH command ID only');
  assert.ok(logs.some(message => message.includes('图片发送完成')));
  assert.equal(logs.some(message => message.includes('图片刷新完成')), false);
  assert.equal(logs.some(message => message.includes('睡眠')), false);
});

test('device operation owns all writes and stale completion cannot release a new operation', async () => {
  const { run, context } = setup();
  const writes = [];
  context.capture = data => writes.push(Array.from(data));
  run(`epdCharacteristic = {writeValueWithResponse: async data => capture(data)};
    globalThis.oldOwner = DeviceOperations.begin('image');`);
  assert.equal(await run('write(EpdCmd.SYNC_TIME_SILENT, [0])'), false);
  assert.equal(await run('sendTimeCommand(1, "calendar")'), false);
  assert.equal(writes.length, 0);
  assert.equal(await run('write(EpdCmd.SYNC_TIME_SILENT, [0], true, false, true, oldOwner)'), true);
  run(`resetVariables(); gattServer = {connected:true};
    epdCharacteristic = {writeValueWithResponse: async data => capture(data)};
    globalThis.newOwner = DeviceOperations.begin('resources'); DeviceOperations.end(oldOwner);`);
  assert.equal(run('DeviceOperations.current === newOwner'), true);
  assert.equal(await run('write(EpdCmd.SYNC_TIME_SILENT, [0], true, false, true, oldOwner)'), false);
  assert.equal(writes.length, 1);
  run('DeviceOperations.end(newOwner)');
});

test('image status rejects old sessions, wrong totals and truncated notifications; cancellation settles its waiter', async () => {
  const { run } = setup();
  run(`bleDevice = {gatt:{connected:true}}; epdCharacteristic = {writeValueWithResponse: async () => {}};
    BleTransfer.sessionId = 42; BleTransfer.expectedBlocks = 3; BleTransfer.logLevel = 0;`);
  const pending = run('BleTransfer.queryStatus(1000)');
  await new Promise(setImmediate);
  for (const bytes of [[0xa1,3,0,3,0,41,1], [0xa1,4,0,4,0,42,1], [0xa1,3,0,4,0,42,1], [0xa1,3,0], [0xa1,3,0,3,0,42,0]]) {
    run(`BleTransfer.handleNotification(Uint8Array.of(${bytes}))`);
    assert.equal(run('BleTransfer.pendingStatus'), null);
  }
  run('BleTransfer.handleNotification(Uint8Array.of(0xa1,3,0,3,0,42,1))');
  assert.equal((await pending).received, 3);
  const cancelled = run('BleTransfer.queryStatus(1000)');
  run('resetVariables()');
  assert.equal(await cancelled, null);
});

test('image packets fit MTU 23 and consecutive layers use distinct sessions', async () => {
  const { run, context } = setup();
  const packets = [];
  context.capture = data => packets.push(Array.from(data));
  run('document.getElementById("mtusize").value = 20');
  run(`bleDevice = {gatt:{connected:true}}; BleTransfer.logLevel = 0; BleTransfer.BATCH_DELAY_MS = 0;
    epdCharacteristic = {writeValueWithResponse: async data => {
      capture(data);
      if (data[0] === EpdCmd.QUERY_STATUS) BleTransfer.handleNotification(Uint8Array.of(
        0xa1, BleTransfer.expectedBlocks, 0, BleTransfer.expectedBlocks, 0, BleTransfer.sessionId, 1));
    }, writeValueWithoutResponse: async data => capture(data)};`);
  assert.equal(await run('BleTransfer.sendImageWithResume(new Uint8Array(25), "bw")'), true);
  const first = run('BleTransfer.sessionId');
  assert.equal(await run('BleTransfer.sendImageWithResume(new Uint8Array(25), "red")'), true);
  assert.notEqual(run('BleTransfer.sessionId'), first);
  assert.ok(packets.every(p => p.length <= 20));
  assert.deepEqual(packets.filter(p => p[0] === 0x30).map(p => p.length), [20, 20, 9, 20, 20, 9]);
});

test('interleavedcount controls the GATT response fence interval with clamped fallbacks', async () => {
  const cases = [['1', 1], ['3', 3], ['7', 7], ['abc', 20], ['0', 1], ['500', 100], [undefined, 20]];
  for (const [value, fenceInterval] of cases) {
    const label = value === undefined ? 'missing input' : `确认间隔='${value}'`;
    const { ok, totalBlocks, responseBlockIds, noResponseBlocks } =
      await runFenceTransfer(value === undefined ? { missing: true } : { value });
    assert.equal(ok, true, `${label}: transfer still succeeds`);
    assert.equal(totalBlocks, 25, `${label}: 300 bytes at MTU 20 = 25 blocks`);
    assert.deepEqual(responseBlockIds, expectedResponseBlockIds(totalBlocks, fenceInterval),
      `${label}: fence every ${fenceInterval} blocks (last block always fenced)`);
    assert.equal(noResponseBlocks, totalBlocks - responseBlockIds.length,
      `${label}: the remaining blocks use the no-response path`);
  }
});

test('disconnect during image reset delay never sends blocks to the replacement connection', async () => {
  const { run, context } = setup();
  const packets = [];
  context.capture = data => packets.push(Array.from(data));
  run(`bleDevice = {gatt:{connected:true}}; BleTransfer.logLevel = 0;
    epdCharacteristic = {writeValueWithResponse: async data => capture(data)};`);
  const work = run('runDeviceOperation("image", owner => BleTransfer.sendImageWithResume(new Uint8Array(20), "bw", null, owner))');
  await new Promise(setImmediate);
  run(`resetVariables(); gattServer = {connected:true}; bleDevice = {gatt:{connected:true}};
    epdCharacteristic = {writeValueWithResponse: async data => capture(data)};
    globalThis.owner = DeviceOperations.begin('resources');`);
  assert.equal(await work, false);
  assert.equal(run('DeviceOperations.current === owner'), true);
  assert.deepEqual(packets.map(p => p[0]), [0x32]);
  run('DeviceOperations.end(owner)');
});

test('selecting each GUI mode sends its command while keeping the connection', async () => {
  const { run, context, logs } = setup();
  const writes = [];
  context.capture = data => writes.push(Array.from(data));
  run(`appVersion = 0x3B; lastWeekStartSent = 0;
    epdCharacteristic = {writeValueWithResponse: async data => {
      capture(data);
      if (data[0] === EpdCmd.SET_MODE)
        handleNotify(new DataView(Uint8Array.of(0xaa, data[2], 0, data[1]).buffer));
    }};`);
  for (const mode of [1, 2, 3, 4, 5]) {
    writes.length = 0;
    assert.equal(await run(`sendTimeCommand(${mode}, 'test mode')`), true);
    assert.deepEqual(writes.map(p => p[0]), [run('EpdCmd.SET_MODE')]);
    assert.equal(writes[0].length, 9);
    assert.equal(writes[0][1], mode);
    assert.equal(run('gattServer.connected'), true);
  }
  assert.ok(logs.some(message => message.includes('无需断开蓝牙')));
  assert.ok(!logs.some(message => message.includes('断开连接后刷新')));
});

test('both todo modes use the shared new-firmware boundary', async () => {
  const { run, context, logs, elements } = setup(); const writes = [];
  context.capture = data => writes.push(Array.from(data));
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION - 1; epdCharacteristic = {writeValueWithResponse: async data => {
    capture(data);
    if (data[0] === EpdCmd.SET_MODE) handleNotify(new DataView(Uint8Array.of(0xaa, data[2], 0, data[1]).buffer));
  }}; updateButtonStatus();`);
  assert.equal(elements.get('todocalendarmodebutton').disabled, true);
  assert.equal(elements.get('todofullmodebutton').disabled, true);
  assert.equal(await run('sendTimeCommand(4, "待办日历")'), false);
  assert.equal(await run('sendTimeCommand(5, "全屏待办")'), false);
  assert.equal(writes.length, 0);
  run('appVersion = NEW_WEB_MIN_FIRMWARE_VERSION; updateButtonStatus()');
  assert.equal(elements.get('todocalendarmodebutton').disabled, false);
  assert.equal(elements.get('todofullmodebutton').disabled, false);
  assert.equal(await run('sendTimeCommand(4, "待办日历")'), true);
  assert.equal(await run('sendTimeCommand(5, "全屏待办")'), true);
  assert.equal(run('displayModeName(5)'), '全屏待办');
  run('updateButtonStatus(true)'); assert.equal(elements.get('todofullmodebutton').disabled, true);
});

test('workspace mode activation can observe cancellation and device acceptance', async () => {
  const { run, context } = setup(); let mode = null;
  context.confirm = () => false;
  context.captureMode = next => { mode = next; };
  run('sendTimeCommand = async mode => { captureMode(mode); return true; }');
  assert.equal(await run('syncTime(5)'), false); assert.equal(mode, null);
  context.confirm = () => true;
  assert.equal(await run('syncTime(5)'), true); assert.equal(mode, 5);
});

test('mode write waits for matching ACK and reports busy or disconnect', async () => {
  const { run, context } = setup();
  const writes = [];
  context.capture = data => writes.push(Array.from(data));
  run('appVersion = 0x38; epdCharacteristic = {writeValueWithResponse: async data => capture(data)};');
  let settled = false;
  const first = run('write(EpdCmd.SET_MODE, [2, 0, 1, 0, 0, 0, 1, 8])')
    .then(result => { settled = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 1);
  assert.equal(settled, false);
  const token = writes[0][2];
  run(`handleNotify(new DataView(Uint8Array.of(0xaa, ${(token + 1) & 255}, 0, 2).buffer))`);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  run(`handleNotify(new DataView(Uint8Array.of(0xaa, ${token}, 0, 2).buffer))`);
  assert.equal(await first, true);

  const second = run('write(EpdCmd.SET_MODE, [3, 0, 1, 0, 0, 0, 2, 8])');
  await new Promise(resolve => setImmediate(resolve));
  run(`handleNotify(new DataView(Uint8Array.of(0xaa, ${writes[1][2]}, 2, 3).buffer))`);
  assert.equal(await second, false);

  const third = run('write(EpdCmd.SET_MODE, [1, 0, 1, 0, 0, 0, 3, 8])');
  await new Promise(resolve => setImmediate(resolve));
  run('resetVariables()');
  assert.equal(await third, false);
});

for (const failure of ['disconnect', 'timeout']) {
  test('service discovery retries on a fresh link after ' + failure, async () => {
    const { context, run, logs } = setup();
    const listeners = new Set();
    const delays = [];
    context.setTimeout = (fn, ms) => {
      delays.push(ms);
      return setTimeout(fn, ms >= 7000 ? 20 : 0);
    };
    let discoveries = 0, connects = 0, drops = 0;
    context.device = {
      name: 'NRF_EPD_TEST',
      addEventListener(_, callback) { listeners.add(callback); },
      removeEventListener(_, callback) { listeners.delete(callback); },
      gatt: {
        connected: false,
        async connect() { ++connects; this.connected = true; return this; },
        disconnect() {
          ++drops;
          this.connected = false;
          for (const callback of [...listeners]) callback({ target: context.device });
        },
        async getPrimaryService() {
          if (++discoveries === 1) {
            if (failure === 'disconnect') this.disconnect();
            return new Promise(() => {});
          }
          return { async getCharacteristic() {
            return { async readValue() { return new DataView(Uint8Array.of(0x20).buffer); } };
          } };
        },
      },
    };
    run("bleDevice = device; resetVariables(); device.addEventListener('gattserverdisconnected', disconnect); showLegacyFirmwareDialog = async () => 'cancel';");
    const pending = run('connect()');
    assert.equal(await run('preConnect()'), false);
    assert.equal(await run('reConnect()'), false);
    await pending;
    assert.equal(connects, 2);
    assert.equal(discoveries, 2);
    assert.equal(drops, 2); // failed link, then old firmware dialog
    assert.equal(listeners.size, 1);
    assert.equal(delays.filter(ms => ms === 12000).length, 2);
    assert.equal(logs.some(line => line.includes('获取服务超时')), failure === 'timeout');
    assert.ok(logs.some(line => line.includes('第 1 次尝试在「发现 EPD 服务」失败') &&
      line.includes(failure === 'timeout' ? '仍显示连接' : '已断开')));
    assert.ok(logs.some(line => line.includes('0x20')));
  });
}

test('current page disconnects firmware below 0x21 before sending INIT', async () => {
  const { run, context, logs } = setup();
  const writes = [];
  context.device = { name: 'NRF_EPD_OLD', gatt: {
    connected: true, disconnect() { this.connected = false; },
    async getPrimaryService() { return { async getCharacteristic(uuid) {
      return uuid.includes('0003-') ? { async readValue() { return new DataView(Uint8Array.of(0x20).buffer); } } :
        { addEventListener() {}, async startNotifications() {}, async writeValueWithResponse(data) { writes.push(data[0]); } };
    } }; },
  } };
  run("bleDevice = device; epdCharacteristic = null; showLegacyFirmwareDialog = async () => 'cancel';");
  await run('connect()');
  assert.deepEqual(writes, []);
  assert.equal(context.device.gatt.connected, false);
  assert.ok(logs.some(message => message.includes('0x20')));
});

test('INIT disconnect stops all subsequent initialization and success UI', async () => {
  const { run, context, elements, logs } = setup();
  const writes = [];
  const characteristic = {
    addEventListener() {}, async startNotifications() {},
    async writeValueWithResponse(data) {
      writes.push(data[0]);
      run('gattServer.connected = false; disconnect();');
      throw new Error('GATT Server is disconnected');
    },
  };
  context.device = { name: 'NRF_EPD_TEST', gatt: {
    connected: true,
    async getPrimaryService() { return { async getCharacteristic(uuid) {
      return uuid.includes('0003-') ? { async readValue() { return new DataView(Uint8Array.of(0x38).buffer); } } : characteristic;
    } }; },
  } };
  run('bleDevice = device; epdCharacteristic = null;');
  await run('connect()');
  assert.deepEqual(writes, [1]);
  assert.equal(elements.get('connectbutton').innerHTML, '连接');
  assert.equal(elements.get('mtusize').value, 20);
  assert.equal(elements.get('reconnectbutton').disabled, false);
  assert.equal(logs.some(message => message.includes('已重新连接')), false);
  assert.equal(logs.some(message => message.includes('读取外置字库')), false);
});

test('queued GATT writes never run after disconnect/reconnect', async () => {
  const { run, context } = setup();
  let release;
  context.blocked = new Promise(resolve => { release = resolve; });
  run('gattWriteTail = blocked; epdCharacteristic = {writeValueWithResponse: () => { throw new Error("stale write ran"); }};');
  const pending = run('write(1)');
  run('disconnect(); gattServer = {connected:true}; epdCharacteristic = {};');
  release();
  assert.equal(await pending, false);
});

test('config readback corrects the debug driver select to the firmware model', () => {
  const { run, context, logs } = setup();
  const driver = context.document.getElementById('epddriver');
  driver.options = [{ value: '01' }, { value: '07' }, { value: '0a' }];
  driver.value = '01';
  driver.querySelector = () => null;
  let ditcherUpdates = 0;
  context.recordDitcherUpdate = () => { ditcherUpdates++; };
  run('updateDitcherOptions = recordDitcherUpdate;');
  const notifyConfig = code => {
    const config = new Array(14).fill(0);
    config[7] = code;
    config[12] = 1;
    run(`handleNotify(new DataView(Uint8Array.from([${config}]).buffer))`);
  };

  // 14 字节配置通知（连接初始化时固件主动上报）：存在对应 option → 选中并记录日志。
  notifyConfig(0x07);
  assert.equal(driver.value, '07');
  assert.ok(logs.some(message => message.includes('已按设备型号纠正驱动选择')));
  assert.equal(ditcherUpdates, 1);

  // 未知型号：保留用户当前选择并警告，不强行改写下拉/画布配置。
  notifyConfig(0x7f);
  assert.equal(driver.value, '07');
  assert.ok(logs.some(message => message.includes('不在驱动列表') && message.includes('保留当前驱动选择')));
  assert.equal(ditcherUpdates, 1);

  // GET_CONFIG (0xA9) 配置回读同样纠正 select；不改变 dither/画布设置。
  driver.value = '01';
  run('configReadWaiter = { generation: connectionGeneration, token: 9, resolve: () => { configReadWaiter = null; } };');
  const response = [0xa9, 9, 0, ...new Array(14).fill(0)];
  response[3 + 7] = 0x0a;
  run(`handleNotify(new DataView(Uint8Array.from([${response}]).buffer))`);
  assert.equal(driver.value, '0a');
  assert.equal(run('configReadWaiter'), null);
  // 0xA9 回读只纠正下拉，不触发 updateDitcherOptions（避免导出时重置画布）。
  assert.equal(ditcherUpdates, 1);
});

test('migration export reads the saved config and rejects stale or changed connections', async () => {
  const { run, context } = setup();
  let exported = null;
  context.URL = { createObjectURL() { return 'blob:test'; }, revokeObjectURL() {} };
  context.Blob = class { constructor(parts) { exported = JSON.parse(parts.join('')); } };
  context.setTimeout = (fn, ms) => setTimeout(fn, Math.min(ms, 5));
  context.document.createElement = () => ({ click() {} });
  const deviceAnnotations = [{ date: '2026-11-24', label: '设备' }];
  context.window.CalendarAnnotations = {
    async readDeviceAnnotations() { return deviceAnnotations; },
    pack(records) { assert.equal(records, deviceAnnotations); return Uint8Array.of(1, 2); },
    cancelCommitWait() {},
  };
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION; lastDeviceConfig = new Uint8Array(14);
    epdCharacteristic = {writeValueWithResponse: async data => {
      if (data[0] === EpdCmd.GET_CONFIG) {
        const response = new Uint8Array(17);
        response[0] = 0xa9; response[1] = data[1]; response[2] = 0; response[15] = 1;
        handleNotify(new DataView(response.buffer));
      }
    }};`);
  assert.equal(await run('exportMigrationBundle()'), true);
  assert.equal(Buffer.from(exported.epd_config_hex, 'hex')[12], 1);

  exported = null;
  context.window.CalendarAnnotations.readDeviceAnnotations = async () => {
    run('connectionGeneration++; epdCharacteristic = {};');
    return deviceAnnotations;
  };
  assert.equal(await run('exportMigrationBundle()'), false);
  assert.equal(exported, null);

  exported = null;
  context.window.CalendarAnnotations.readDeviceAnnotations = async () => deviceAnnotations;
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION - 1;
    lastDeviceConfig = new Uint8Array(14); legacyConfigDirty = true;`);
  assert.equal(await run('exportMigrationBundle()'), false);
  assert.equal(exported, null);
});

test('current page uses compact display and CRC image command IDs', () => {
  const { run } = setup();
  assert.deepEqual(Array.from(run('[EpdCmd.REFRESH, EpdCmd.SLEEP, EpdCmd.WRITE_BLOCK, EpdCmd.QUERY_STATUS, EpdCmd.RESET_TRANSFER]')),
                   [0x03, 0x04, 0x30, 0x31, 0x32]);
  assert.equal(run('EpdCmd.WRITE_IMG'), undefined);
  assert.equal(run('EpdCmd.SEND_CMD'), undefined);
  assert.equal(run('EpdCmd.SEND_DATA'), undefined);
});

test('CRC transfer errors do not fall back to the retired image command', async () => {
  const { run } = setup();
  run('BleTransfer.sendImageWithResume = async () => { throw new Error("CRC failed"); };');
  await assert.rejects(run('writeImageCRC(Uint8Array.of(255))'), /CRC failed/);
  assert.equal(run('typeof writeImage'), 'undefined');
});

test('CRC blocks use the shared export lock and never reach GATT during export', async () => {
  const { run } = setup();
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION; bleDevice = {gatt: {connected: true}};
    migrationExport = {}; rawWrites = 0;
    epdCharacteristic = {
      writeValueWithResponse: async () => rawWrites++,
      writeValueWithoutResponse: async () => rawWrites++,
    };`);
  await assert.rejects(run('BleTransfer.sendBlockFast(0, 1, Uint8Array.of(255))'),
                       /BLE write rejected/);
  assert.equal(run('rawWrites'), 0);
});

test('idle-capable disconnect offers manual reconnect without claiming a cause', () => {
  const { run, logs, elements } = setup();
  run(`deviceCapabilities=0x7e03; bleDevice={gatt:{connected:false}}; disconnect();`);
  assert(logs.some(line => line.includes('空闲省电断连') && line.includes('重新连接')));
  assert.match(elements.get('status').innerHTML, /重新连接/);
  assert.equal(elements.get('reconnectbutton').disabled, false);
  assert.equal(run('gattServer'), null);
  assert.equal(run('deviceCapabilities'), 0);
});

test('full and earlier lite retain their original disconnect message', () => {
  for (const caps of [0,0x10ff,0x5e03]) {
    const { run, logs } = setup();
    run(`deviceCapabilities=${caps}; disconnect();`);
    assert(logs.includes('已断开连接.'));
    assert(!logs.some(line => line.includes('空闲省电断连')));
  }
});

test('internal connection retries do not show an idle disconnect prompt', () => {
  const { run, logs } = setup();
  run('deviceCapabilities=0x7e03; internalDisconnectInProgress=true; disconnect();');
  assert(!logs.some(line => line.includes('空闲省电断连')));
});

for (const [id, width, height] of [['04', 400, 300], ['02', 400, 300], ['07', 800, 480]]) {
  test(`model ${id} sends identical native bit planes for all four physical placements`, async () => {
    const mono = id === '04', mode = mono ? 'blackWhiteColor' : 'threeColor';
    const { run, context, elements, layers, writes } = setupTimedImageSend();
    const driver = elements.get('epddriver');
    driver.value = id;
    driver.options = [{ getAttribute: name => name === 'data-size' ? `panel_${width}_${height}` : mode }];
    elements.get('ditherMode').value = mode;
    context.ImageData = class {
      constructor(w, h) { this.width = w; this.height = h; this.data = new Uint8ClampedArray(4 * w * h).fill(255); }
    };
    run(fs.readFileSync(path.join(__dirname, '../html/js/dithering.js'), 'utf8'));
    const black = new Uint8Array(width * height / 8).fill(255), red = black.slice();
    let preview = new context.ImageData(width, height);
    for (let i = 0; i < width * height; i++) {
      const color = (i * 37 + Math.floor(i / width) * 13) % 29;
      if (color >= 9) continue;
      const isRed = !mono && color < 4;
      preview.data.set([isRed ? 255 : 0, 0, 0, 255], i * 4);
      (isRed ? red : black)[i >> 3] &= ~(128 >> (i % 8));
    }
    for (let turn = 0; turn < 4; turn++) {
      // Simulate turning the panel clockwise in the user's hands. The sender
      // must invert that placement before the 1-bit row packing and layer split.
      context.preview = preview;
      run(`canvas = preview; ctx = {getImageData: () => preview}; restoreCanvasOrientation(${turn});`);
      layers.length = writes.length = 0;
      const sent = run('sendimg()');
      await new Promise(setImmediate);
      assert.equal(writes[0]?.[0], 0x03);
      run(`handleNotify(new DataView(Uint8Array.of(0xab, ${writes[0][2]}, 0, 3).buffer))`);
      await sent;
      assert.deepEqual(layers.map(layer => layer.step), mono ? ['bw'] : ['bw', 'red']);
      assert.deepEqual(Uint8Array.from(layers[0].data), black);
      if (!mono) assert.deepEqual(Uint8Array.from(layers[1].data), red);
      const { width: w, height: h } = preview;
      const rotated = new context.ImageData(h, w);
      const src = new Uint32Array(preview.data.buffer), dst = new Uint32Array(rotated.data.buffer);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) dst[x * h + h - 1 - y] = src[y * w + x];
      preview = rotated;
    }
  });
}

test('dimensions inconsistent with the selected placement stop before any BLE writes', async () => {
  const { run, layers, writes, logs } = setupTimedImageSend();
  run('showToast = () => {}; restoreCanvasOrientation(1)');
  await run('sendimg()');
  assert.equal(layers.length + writes.length, 0);
  assert.ok(logs.some(message => message.includes('屏幕原生尺寸')));
});

test('image preflight rejects an oversized second layer before the first write', async () => {
  const {run, layers, writes, context, logs} = setupTimedImageSend();
  run('recordDataLength(20); BleTransfer.rleSupported = true;');
  context.RleCodec = { encodePrefix: bytes => bytes[0] === 255 ?
    {rawBytes: bytes.length, payload: Uint8Array.of(0xff, 0xff)} : null };
  context.processImageData = () => new Uint8Array(30000).fill(255, 0, 15000);
  await run('sendimg()');
  assert.equal(layers.length, 0);
  assert.equal(writes.length, 0);
  assert.ok(logs.some(message => /颜色图层.*20 B.*超过512/.test(message)));
});

test('4.2 monochrome refuses a three-color upload before negotiation', async () => {
  const {run, layers, writes, logs} = setupTimedImageSend();
  run('deviceCapabilitiesKnown=true; deviceCapabilities=0x7f1b; deviceModelId=4;');
  await run('sendimg()');
  assert.equal(layers.length + writes.length, 0);
  assert.ok(logs.some(message => message.includes('不支持红色图层')));
});

test('driver setup verifies saved model, signal pins and enable pin', async () => {
  const {run, context, logs} = setup();
  context.confirm = () => true;
  context.document.getElementById('epdpins').value = '1413060504030207';
  context.document.getElementById('epddriver').value = '07';
  run(`appVersion = NEW_WEB_MIN_FIRMWARE_VERSION;
    write = async () => { driverInitHasPinAck = true; return true; };
    let savedPins = [20,19,6,5,4,3,2,7,255,18,7,1,0,0];
    readMigrationConfig = async () => Uint8Array.from(savedPins);`);
  for (const index of [2, 7, 10]) {
    run('savedPins[' + index + '] ^= 1');
    await run('setDriver()');
    assert.match(logs.at(-1), /回读与请求不一致/);
    run('savedPins[' + index + '] ^= 1');
  }
  await run('setDriver()');
  assert.match(logs.at(-1), /驱动配置已设置/);
});
test('quick reconnect uses only the saved device ID and ignores double clicks', async () => {
  const { run, context, elements } = setup();
  const saved = { id: 'last', name: 'NRF_EPD_ONE', gatt: {}, addEventListener() {} };
  context.window.localStorage = { getItem: () => 'last' };
  context.navigator = { bluetooth: { getDevices: async () => [{ ...saved, id: 'other' }, saved] } };
  run('resetVariables(); updateButtonStatus(); let calls = 0; connect = async () => ++calls');
  assert.equal(elements.get('reconnectbutton').disabled, false);
  const pending = run('reConnect()');
  assert.equal(await run('reConnect()'), false);
  await pending;
  assert.equal(run('bleDevice'), saved);
  assert.equal(run('calls'), 1);
  assert.equal(run('isConnecting'), false);
});

test('manual reconnect switches only to the selected authorized device', async () => {
  const { run, context } = setup();
  const first = { id: 'first', gatt: {}, addEventListener() {} };
  const second = { ...first, id: 'second' };
  context.window.localStorage = { getItem: () => 'first' };
  context.navigator = { bluetooth: { getDevices: async () => [first, second] } };
  run('resetVariables(); showToast = () => {}; let calls = 0; connect = async () => ++calls');
  await run('reConnect()');
  assert.equal(run('bleDevice'), first);
  assert.equal(await run('reConnect("revoked")'), false);
  assert.equal(run('bleDevice'), first);
  assert.equal(run('calls'), 1);
  await run('reConnect("second")');
  assert.equal(run('bleDevice'), second);
  assert.equal(run('calls'), 2);
});

test('missing authorization never connects a different device or opens the chooser automatically', async () => {
  const { run, context } = setup();
  context.window.localStorage = { getItem: () => 'revoked' };
  context.navigator = { bluetooth: { getDevices: async () => [{ id: 'other', gatt: {} }] } };
  run('resetVariables(); showToast = () => {}; connect = () => { throw Error("unexpected"); }');
  assert.equal(await run('reConnect()'), false);
  assert.equal(run('bleDevice'), undefined);
  assert.match(run('disconnectHint'), /重新选择/);
  assert.equal(run('isConnecting'), false);
});

test('extending the idle window sends a single read without persisting settings', async () => {
  const { run } = setup();
  run('liteIdleTimeout = 120; showToast = () => {}; let requests = []; requestLiteIdleTimeout = async (op, bytes) => { requests.push([op, ...bytes]); return 120; }');
  assert.equal(await run('extendConnection()'), true);
  assert.equal(run('JSON.stringify(requests)'), '[[0]]');
  run('liteIdleTimeout = 0');
  assert.equal(await run('extendConnection()'), false);
  assert.equal(run('requests.length'), 1);
});

test('image ETA counts packets across different RLE ratios and excludes layer reset delays', async () => {
  const { run, context } = setup();
  const readings = [];
  context.sampleStatus = () => readings.push(run('document.getElementById("status").innerHTML'));
  await run(`(async () => {
    const estimate = imagePacketEstimator();
    let now = 0;
    BleTransfer.sendImageWithResume = async (data, step, report) => {
      for (const n of [1,2,3,1,2,3]) {
        now += n === 1 ? 7000 : 500;
        report(n, 3, {bytesPerSecond: 100000});
        sampleStatus();
      }
    };
    const plan = [{rawBytes: 4000}, {rawBytes: 80}, {rawBytes: 16}];
    await writeImageCRC(new Uint8Array(4096), 'bw', null, plan, 0, 8192,
      (n, remaining) => estimate(n, remaining, now), 9);
  })()`);
  assert.match(readings[0], /测速中/);
  assert.match(readings[1], /预计剩余 5 秒/);
  assert.match(readings[2], /等待图层校验/);
  assert.match(readings[3], /第 1 次重传.*预计剩余 6 秒/);
  assert.match(readings[4], /预计剩余 5 秒/);
});

test('image progress tracks raw RLE sizes across two layers and a retry', async () => {
  const { run, context } = setup();
  const readings = [];
  context.sample = () => readings.push([run('document.getElementById("imageTransferProgress").value'),
    run('document.getElementById("status").innerHTML')]);
  await run(`(async () => {
    BleTransfer.sendImageWithResume = async (data, step, report) => {
      for (const n of [1,2,1,2]) { report(n, 2, {bytesPerSecond: 1024}); sample(); }
    };
    for (const [step, offset] of [['bw',0], ['red',4096]])
      await writeImageCRC(new Uint8Array(4096), step, null, [{rawBytes:1024},{rawBytes:3072}], offset, 8192);
  })()`);
  assert.deepEqual(readings.map(r => r[0]), [1024,4096,1024,4096,5120,8192,5120,8192]);
  assert.match(readings[0][1], /黑白.*预计剩余 7 秒/);
  assert.match(readings[4][1], /红色.*预计剩余 3 秒/);
  assert.match(readings.at(-1)[1], /100%.*等待图层校验/);
});

function consoleFixture() {
  const { run, context, elements } = setup();
  const timers = new Map();
  Object.assign(context.window, {
    document: Object.assign(context.document, { readyState: 'loading', addEventListener() {} }),
    navigator: { bluetooth: {} },
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
    Date: { now: () => 0 },
  });
  context.Date = context.window.Date;
  run(fs.readFileSync(path.join(__dirname, '../html/js/console_ui.js'), 'utf8'));
  return { ui: context.window.ConsoleUI, env: context.window, elements, timers };
}

test('idle notice follows BLE activity and disappears on disconnect or disabled timeout', () => {
  const { ui, env, elements, timers } = consoleFixture();
  ui.updateConnection({ connected: true, idleSeconds: 120 });
  assert.deepEqual([...timers.values()], [100000]);
  env.Date.now = () => 5000;
  ui.noteActivity();
  assert.equal(timers.size, 1);
  env.Date.now = () => 105000;
  timers.keys().next().value();
  assert.equal(elements.get('idleNotice').hidden, false);
  ui.updateConnection({ busy: true });
  assert.equal(elements.get('idleNotice').hidden, true);
  ui.updateConnection({ busy: false, idleSeconds: 0 });
  assert.equal(timers.size, 0);
  ui.updateConnection({ connected: false });
  assert.equal(elements.get('idleNotice').hidden, true);
});

test('a late wake lock is released after disconnect, with one request per transfer', async () => {
  const { ui, env } = consoleFixture();
  let grant, requested = 0, released = 0;
  env.navigator.wakeLock = { request() { requested++; return new Promise(resolve => { grant = resolve; }); } };
  ui.updateConnection({ connected: true, busy: true, operation: 'image' });
  ui.updateConnection({ busy: true });
  await new Promise(setImmediate);
  assert.equal(requested, 1);
  ui.updateConnection({ connected: false });
  grant({ release() { released++; } });
  await new Promise(setImmediate);
  assert.equal(released, 1);
  ui.updateConnection({ connected: true, busy: true, operation: 'calendar-sync' });
  await new Promise(setImmediate);
  assert.equal(requested, 2);
  grant({ release() { released++; } });
  ui.updateConnection({ busy: false });
  await new Promise(setImmediate);
  assert.equal(released, 2);
});

test('manual disconnect remains identifiable when the browser delivers the event later', async () => {
  const { run } = setup();
  run(`bleDevice = { gatt: gattServer };
    gattServer.disconnect = () => { gattServer.connected = false; };
    modeTimeConfirmed = true; appVersion = 0x21;`);
  assert.equal(await run('disconnectFromConsole()'), true);
  assert.equal(run('DeviceOperations.current'), null);
  run('disconnect()');
  assert.match(run('disconnectHint'), /主动断开/);
  assert.equal(run('manualDisconnectDevice'), null);
});

test('saved TODO display reuses a confirmed mode only on the same link and week start', async () => {
  const { run, context } = setup();
  const sent = [];
  context.captureMode = mode => sent.push(mode);
  run(`appVersion = 0x21;
    epdCharacteristic = {writeValueWithResponse: async data => {
      captureMode(data[1]);
      handleNotify(new DataView(Uint8Array.of(0xaa, data[2], 0, data[1]).buffer));
    }};
    syncBeforeDisconnect = async owner => {DeviceOperations.assert(owner);captureMode('sync');return true;};`);
  for (const mode of [4,4,5]) assert.equal(await run('runDeviceOperation("todo",owner => displaySavedTodo('+mode+',owner))'),true);
  assert.deepEqual(sent,[4,'sync',5]);
  run('resetVariables()');
  assert.equal(run('confirmedDisplayMode'),null);
});
