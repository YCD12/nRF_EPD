'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const filename = path.resolve(__dirname, '../html/js/dfu.js');
const source = fs.readFileSync(filename, 'utf8');

function harness(prn = 0, packetSize = 20) {
  const timers = new Map();
  let nextTimer = 0;
  let clock = 0;
  const window = {};
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,
    'window.__transport = { LocalSecureDfu, makeCrc32, OP };})();'), {
    window, navigator: {}, TextDecoder, performance: { now: () => clock },
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  }, { filename });
  const { LocalSecureDfu, makeCrc32, OP } = window.__transport;
  const crc32 = makeCrc32();
  const client = new LocalSecureDfu(crc32, {}, 0, { prn, packetSize });
  client.delay = 0;
  return {
    client, crc32, OP, timers,
    advance(ms) { clock += ms; },
    fire(ms) {
      const pending = [...timers].filter(([, timer]) => timer.ms === ms);
      assert.ok(pending.length, `expected a ${ms}ms timer`);
      for (const [id, timer] of pending) { timers.delete(id); timer.fn(); }
    },
  };
}

async function flush() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

function characteristic() {
  const listeners = new Set();
  return {
    addEventListener(event, listener) { listeners.add(listener); },
    removeEventListener(event, listener) { listeners.delete(listener); },
    notify(opcode, words = [], result = 1) {
      const bytes = new Uint8Array(3 + 4 * words.length);
      bytes.set([0x60, opcode, result]);
      this.value = new DataView(bytes.buffer);
      words.forEach((word, i) => this.value.setUint32(3 + i * 4, word >>> 0, true));
      for (const listener of listeners) listener({ target: this });
    },
  };
}

function device() {
  const listeners = new Set();
  return {
    gatt: { connected: true },
    get listenerCount() { return listeners.size; },
    addEventListener(event, listener) { listeners.add(listener); },
    removeEventListener(event, listener) { listeners.delete(listener); },
    disconnect() {
      this.gatt.connected = false;
      for (const listener of listeners) listener();
    },
  };
}

function bind(client, control) {
  client.controlChar = control;
  client.bindNotificationHandler(control, 'control');
}

test('only the first application connection gets the longer timeout', async () => {
  for (const application of [true, false]) {
    const { client, fire, timers } = harness();
    const delays = [];
    client.delayPromise = async ms => { delays.push(ms); };
    const link = device();
    link.gatt = { connected: false, connect: () => new Promise(() => {}), disconnect() {} };
    const connecting = application ? client.switchToDfuMode(link) : client.connect(link);
    const rejected = assert.rejects(connecting, /GATT连接超时\(5000ms\)/);
    for (const ms of application ? [8000, 5000, 5000] : [5000, 5000, 5000, 5000]) {
      fire(ms);
      await flush();
    }
    await rejected;
    assert.deepEqual(delays, application ? [1000, 2000] : [1000, 2000, 3000]);
    assert.equal(timers.size, 0);
  }
});

test('bootloader retries on the same device after a dropped link, discovery timeout and another drop', async () => {
  const { client, fire, timers } = harness();
  const link = device();
  const reads = [];
  let attempts = 0;
  let lateService;
  let staleReads = 0;
  const chars = [characteristic(), characteristic()];
  link.gatt = {
    connected: false,
    async connect() { attempts++; this.connected = true; return this; },
    disconnect() { link.disconnect(); },
    async getPrimaryService() {
      reads.push(attempts);
      if (attempts === 2) return new Promise(resolve => { lateService = resolve; });
      if (attempts === 3) return new Promise(() => {});
      return { getCharacteristics: async () => chars };
    },
  };
  client.delayPromise = async ms => {
    // Some stacks clear connected before delivering the disconnect event.
    if (ms === 300 && attempts === 1) link.gatt.connected = false;
  };
  const result = client.gattConnect(link);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [2]);
  fire(6000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(reads, [2, 3]);
  link.disconnect();
  assert.equal(await result, chars);
  assert.deepEqual(reads, [2, 3, 4]);
  lateService({ getCharacteristics() { staleReads++; } });
  await flush();
  assert.equal(staleReads, 0);
  assert.equal(link.listenerCount, 0);
  assert.equal(timers.size, 0);
});

for (const stage of ['service', 'characteristics']) {
  test(`a disconnect during ${stage} discovery immediately releases its timer and listener`, async () => {
    const { client, timers } = harness();
    const link = device();
    client.delayPromise = async () => {};
    const stalled = () => new Promise(() => {});
    link.gatt.getPrimaryService = stage === 'service' ? stalled : async () => ({ getCharacteristics: stalled });
    const rejected = assert.rejects(client.gattConnect(link, { maxAttempts: 1 }), /连接已断开/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...timers.values()].map(timer => timer.ms), [stage === 'service' ? 6000 : 5000]);
    link.disconnect();
    await rejected;
    assert.equal(link.listenerCount, 0);
    assert.equal(timers.size, 0);
  });
}

test('a timed out connection that completes during backoff is released before retrying', async () => {
  const { client, fire, timers } = harness();
  const link = device();
  let connectCalls = 0;
  let lateConnect;
  const reads = [];
  link.gatt = {
    connected: false,
    async connect() {
      assert.equal(this.connected, false);
      if (++connectCalls === 1) await new Promise(resolve => { lateConnect = resolve; });
      this.connected = true;
      return this;
    },
    disconnect() { link.disconnect(); },
    async getPrimaryService() {
      reads.push(connectCalls);
      return { getCharacteristics: async () => [] };
    },
  };
  client.delayPromise = async ms => { if (ms === 1000) lateConnect(); };
  const result = client.gattConnect(link);
  fire(5000);
  await result;
  assert.deepEqual(reads, [2]);
  assert.equal(link.listenerCount, 0);
  assert.equal(timers.size, 0);
});

test('a missing DFU service cannot be mistaken for cancelling the Bluetooth picker', async () => {
  const { client, timers } = harness();
  const link = device();
  link.gatt.getPrimaryService = async () => { throw Object.assign(new Error('missing'), { name: 'NotFoundError' }); };
  client.delayPromise = async () => {};
  await assert.rejects(client.gattConnect(link, { maxAttempts: 1 }), error =>
    error.name !== 'NotFoundError' && error.message.includes('未找到 DFU 服务'));
  assert.equal(timers.size, 0);
});

test('disconnect during a stalled control subscription releases the update before any write', async () => {
  const { client, timers } = harness(16, 40);
  const link = device();
  const control = characteristic();
  control.uuid = '8ec90001-f315-4f60-9fb8-838830daea50';
  control.properties = { notify: true };
  control.startNotifications = () => new Promise(() => {});
  client.gattConnect = async () => [control, { uuid: '8ec90002-f315-4f60-9fb8-838830daea50' }];
  let started = false;
  const pending = client.update(link, new ArrayBuffer(1), new ArrayBuffer(80), () => { started = true; });
  await flush();
  link.disconnect();
  await assert.rejects(pending, /disconnected/);
  assert.equal(started, false);
  assert.equal(link.listenerCount, 0);
  assert.equal(timers.size, 0);
});

test('a late CREATE response cancels the delayed retry after packets have started', async () => {
  const { client, OP, fire, timers } = harness();
  const control = characteristic();
  bind(client, control);
  let creates = 0;
  let received = 0;
  control.writeValue = async bytes => {
    if (bytes[0] === OP.CREATE_DATA[0]) {
      creates++;
      received = 0;
      throw new Error('GATT operation failed after the device received CREATE');
    }
    control.notify(bytes[0], [4096, received, 0]);
  };
  const creation = client.sendControl(OP.CREATE_DATA, new Uint32Array([40]).buffer);
  await flush();
  control.notify(OP.CREATE_DATA[0]);
  await creation;
  received = 20;
  const selected = await client.sendControl(OP.SELECT_DATA);
  assert.equal(selected.getUint32(4, true), 20);
  fire(500);
  await flush();
  assert.equal(creates, 1, 'a stale CREATE must not erase the next object');
  assert.equal(received, 20);
  assert.equal(timers.size, 0);
});

test('notification before write rejection does not schedule a retry', async () => {
  const { client, OP, timers } = harness();
  const control = characteristic();
  bind(client, control);
  let writes = 0;
  control.writeValue = async bytes => {
    writes++;
    control.notify(bytes[0]);
    throw new Error('late write rejection');
  };
  await client.sendControl(OP.EXECUTE);
  await flush();
  assert.equal(writes, 1);
  assert.equal(timers.size, 0);
});

test('an unanswered failed write can retry once and resolve through notifications', async () => {
  const { client, OP, fire, timers } = harness();
  const control = characteristic();
  bind(client, control);
  let writes = 0;
  control.writeValue = async bytes => {
    if (++writes === 1) throw new Error('GATT busy');
    control.notify(bytes[0]);
  };
  const operation = client.sendControl(OP.EXECUTE);
  await flush();
  fire(500);
  await operation;
  assert.equal(writes, 2);
  assert.equal(timers.size, 0);
  assert.equal(Object.keys(client.notifyFns).length, 0);
});

test('a failed retry rejects and removes the response timeout', async () => {
  const { client, OP, fire, timers } = harness();
  const control = characteristic();
  bind(client, control);
  let writes = 0;
  control.writeValue = async () => { writes++; throw new Error('persistent write failure'); };
  const rejected = assert.rejects(client.sendControl(OP.EXECUTE), /persistent write failure/);
  await flush();
  fire(500);
  await rejected;
  assert.equal(writes, 2);
  assert.equal(timers.size, 0);
});

test('response timeout cancels a delayed write retry', async () => {
  const { client, OP, fire, timers } = harness();
  const control = characteristic();
  bind(client, control);
  let writes = 0;
  control.writeValue = async () => { writes++; throw new Error('write rejected'); };
  const rejected = assert.rejects(client.sendControl(OP.EXECUTE), /DFU response timeout/);
  await flush();
  fire(10000);
  await rejected;
  fire(500);
  await flush();
  assert.equal(writes, 1);
  assert.equal(timers.size, 0);
});

for (const disconnect of [true, false]) {
  test(`a delayed retry cannot cross connection generations (disconnect=${disconnect})`, async () => {
    const { client, OP, fire, timers } = harness();
    const original = device();
    client.bindDisconnectHandler(original);
    const control = characteristic();
    bind(client, control);
    let writes = 0;
    control.writeValue = async () => { writes++; throw new Error('write rejected'); };
    const rejected = assert.rejects(client.sendControl(OP.EXECUTE), /disconnected|connection changed/);
    await flush();
    const staleDisconnect = client.disconnectHandler;
    if (disconnect) original.disconnect();
    original.gatt.connected = true;
    client.bindDisconnectHandler(original);
    const replacement = characteristic();
    bind(client, replacement);
    staleDisconnect();
    assert.equal(client.controlChar, replacement, 'an old disconnect must not clear the new connection');
    fire(500);
    await rejected;
    assert.equal(writes, 1);
    assert.equal(timers.size, 0);
  });
}

test('old retry cleanup preserves a new connection request with the same opcode', async () => {
  const { client, OP, fire, timers } = harness();
  client.bindDisconnectHandler(device());
  const original = characteristic();
  bind(client, original);
  original.writeValue = async () => { throw new Error('write rejected'); };
  const oldRejected = assert.rejects(client.sendControl(OP.EXECUTE), /connection changed/);
  await flush();
  client.bindDisconnectHandler(device());
  const replacement = characteristic();
  bind(client, replacement);
  replacement.writeValue = async () => {};
  const newOperation = client.sendControl(OP.EXECUTE);
  fire(500);
  await oldRejected;
  assert.ok(client.notifyFns[OP.EXECUTE[0]], 'old cleanup must leave the new waiter installed');
  replacement.notify(OP.EXECUTE[0]);
  await newOperation;
  assert.equal(timers.size, 0);
});

// Exercise actual sendControl/sendOperation/handleNotification, rather than
// mocking sendControl as the resume state-machine tests do.
function transferRig({ prn = 0, wrongOffset = false, wrongCrc = false, stalePrn = false,
  length = 60, receipt, dropAt, busyAt, corruptAt, packetSize, maxWrite = Infinity, truncate = false } = {}) {
  const rig = harness(prn, packetSize);
  const { client, crc32, OP } = rig;
  client.delayPromise = async () => {};
  const control = characteristic();
  bind(client, control);
  const firmware = Uint8Array.from({ length }, (_, i) => i * 3 + 1);
  const received = new Uint8Array(firmware.length);
  const state = { offset: 0, committed: 0, writes: [], verification: false,
    packets: 0, creates: [], selects: [], windows: [], receipts: 0, logs: [], delays: [], sizes: [] };
  client.addEventListener('log', event => state.logs.push(event.message));
  let count = 0;
  let busy = false;
  client.packetChar = {
    properties: { write: false, writeWithoutResponse: true },
    async writeValueWithoutResponse(packet) {
      if (busyAt === state.packets && !busy) {
        busy = true;
        throw new Error('GATT operation already in progress');
      }
      state.sizes.push(packet.byteLength);
      if (packet.byteLength > maxWrite && !truncate) throw new Error('GATT operation failed');
      const bytes = new Uint8Array(packet).subarray(0, maxWrite);
      state.packets++;
      state.delays.push(client.packetDelay);
      if (state.packets === dropAt) return;
      received.set(bytes, state.offset);
      if (state.packets === corruptAt) received[state.offset] ^= 1;
      state.offset += bytes.length;
      state.verification = true;
      if (prn > 0 && ++count === prn) {
        count = 0;
        state.receipts++;
        const words = [state.offset, crc32(received.slice(0, state.offset))];
        if (receipt) receipt(control, words, state);
        else control.notify(OP.CALCULATE_CHECKSUM[0], words);
      }
    },
  };
  control.writeValue = async bytes => {
    state.writes.push(bytes[0]);
    if (bytes[0] === OP.SELECT_DATA[0]) {
      state.selects.push(state.packets);
      if (state.verification && stalePrn) {
        control.notify(OP.CALCULATE_CHECKSUM[0], [20, crc32(received.slice(0, 20))]);
      }
      const offset = state.verification && wrongOffset ? state.offset - 1 : state.offset;
      const crc = crc32(received.slice(0, offset)) ^ (state.verification && wrongCrc ? 1 : 0);
      control.notify(bytes[0], [4096, offset, crc]);
    } else if (bytes[0] === OP.CREATE_DATA[0]) {
      count = 0;
      state.creates.push(state.committed);
      state.offset = state.committed;
      state.verification = false;
      control.notify(bytes[0]);
    } else if (bytes[0] === OP.SET_PRN[0]) {
      prn = bytes[1] | (bytes[2] << 8);
      count = 0;
      state.windows.push(prn);
      control.notify(bytes[0]);
    } else if (bytes[0] === OP.EXECUTE[0]) {
      state.committed = state.offset;
      control.notify(bytes[0]);
    } else {
      assert.fail(`unexpected control opcode ${bytes[0]}`);
    }
  };
  return { ...rig, state, received, firmware, control,
    transfer: () => client.transfer(firmware.buffer, 'firmware', OP.SELECT_DATA, OP.CREATE_DATA) };
}

for (const fault of ['offset', 'crc', 'short', 'error']) {
  test(`a queued PRN with invalid ${fault} requires SELECT before the next packet`, async () => {
    const rig = transferRig({ prn: 16, length: 800, receipt(control, words, state) {
      if (state.receipts > 1) return control.notify(3, words);
      if (fault === 'offset') words[0] -= 20;
      if (fault === 'crc') words[1] ^= 1;
      if (fault === 'short') words = [];
      control.notify(3, words, fault === 'error' ? 0x0b : 1);
    } });
    await rig.transfer();
    assert.deepEqual(rig.state.selects, [0, 0, 16, 40]);
    assert.deepEqual(rig.state.windows, [12]);
    assert.deepEqual(rig.received, rig.firmware);
    assert.equal(rig.state.receipts, 3);
    assert.equal(rig.timers.size, 0);
  });
}

test('malformed live PRN settles the waiter and is verified via SELECT', async () => {
  const rig = transferRig({ prn: 2, receipt() {} });
  const pending = rig.transfer();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(rig.client.prnResolver);
  rig.control.notify(3, []);
  await pending;
  assert.deepEqual(rig.state.selects, [0, 0, 2, 3]);
  assert.equal(rig.timers.size, 0);
});

test('lost PRN confirms the prefix, retains flow control and slows down', async () => {
  const rig = transferRig({ prn: 16, length: 680, receipt(control, words, state) {
    if (state.receipts > 1) control.notify(3, words);
  } });
  const pending = rig.transfer();
  await new Promise(resolve => setImmediate(resolve));
  rig.fire(4000);
  await pending;
  assert.deepEqual(rig.state.selects, [0, 0, 16, 34]);
  assert.deepEqual(rig.state.windows, [12]);
  assert.ok(rig.state.delays[16] >= 10);
  assert.equal(rig.client.forceWriteWithResponse, false);
  assert.deepEqual(rig.received, rig.firmware);
  assert.equal(rig.timers.size, 0);
});

test('a missing data packet causes a PRN timeout and a verified page restart', async () => {
  const rig = transferRig({ prn: 16, length: 800, dropAt: 9 });
  const pending = rig.transfer();
  await new Promise(resolve => setImmediate(resolve));
  rig.fire(4000);
  await pending;
  assert.deepEqual(rig.state.selects.slice(0, 4), [0, 0, 16, 16]);
  assert.deepEqual(rig.state.creates, [0, 0]);
  assert.equal(rig.state.packets, 16 + 40);
  assert.deepEqual(rig.received, rig.firmware);
  assert.equal(rig.timers.size, 0);
});

test('a rejected SET_PRN stops the transfer without changing the local window', async () => {
  const rig = transferRig({ prn: 16, length: 800, receipt(control) { control.notify(3, []); } });
  const write = rig.control.writeValue;
  rig.control.writeValue = async bytes => {
    if (bytes[0] === rig.OP.SET_PRN[0]) rig.control.notify(bytes[0], [], 0x08);
    else await write(bytes);
  };
  await assert.rejects(rig.transfer(), error => error.dfuResult === 0x08);
  assert.equal(rig.client.prn, 16);
  assert.equal(rig.state.packets, 16);
  assert.equal(rig.state.committed, 0);
  assert.equal(rig.timers.size, 0);
});

for (const disconnect of [true, false]) {
  test(`a stalled large write cannot restart the object after ${disconnect ? 'disconnect' : 'timeout'}`, async () => {
    const rig = transferRig({ prn: 16, packetSize: 40, length: 720 });
    const link = device();
    rig.client.bindDisconnectHandler(link);
    let completeWrite;
    rig.client.packetChar.writeValueWithoutResponse = () => new Promise(resolve => { completeWrite = resolve; });
    const rejected = assert.rejects(rig.transfer(), disconnect ? /disconnected/ : /分片写入超时/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(typeof completeWrite, 'function');
    if (disconnect) link.disconnect();
    else rig.fire(5000);
    await rejected;
    completeWrite();
    await flush();
    assert.deepEqual(rig.state.creates, [0]);
    assert.equal(rig.state.writes.includes(rig.OP.EXECUTE[0]), false);
    assert.equal(rig.timers.size, 0);
    assert.equal(link.listenerCount, disconnect ? 0 : 1);
  });
}

test('disconnect immediately cancels a pending PRN without a fallback write', async () => {
  const rig = transferRig({ prn: 2, receipt() {} });
  const link = device();
  rig.client.bindDisconnectHandler(link);
  const rejected = assert.rejects(rig.transfer(), /disconnected|断开/);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(rig.client.prnResolver);
  link.disconnect();
  assert.equal(rig.timers.size, 0);
  await rejected;
  assert.equal(rig.state.packets, 2);
  assert.equal(rig.client.prn, 2);
  assert.equal(rig.client.prnResolver, null);
});

test('a corrupt packet on page two rolls back only that page, before sending more data', async () => {
  const rig = transferRig({ prn: 16, length: 5100, corruptAt: 211 });
  await rig.transfer();
  assert.deepEqual(rig.state.creates, [0, 4096, 4096]);
  assert.deepEqual(rig.state.windows, [12]);
  assert.equal(rig.state.packets, 205 + 16 + 51);
  assert.deepEqual(rig.received, rig.firmware);
  assert.equal(rig.state.committed, rig.firmware.length);
});

test('a missing tail after the last PRN is retried at object verification', async () => {
  const rig = transferRig({ prn: 2, dropAt: 3 });
  await rig.transfer();
  assert.deepEqual(rig.state.creates, [0, 0]);
  assert.deepEqual(rig.received, rig.firmware);
});

test('the upgrade page defaults to a 40 byte firmware probe and PRN 16', () => {
  const html = fs.readFileSync(path.resolve(__dirname, '../html/dfu.html'), 'utf8');
  const selected = id => html.split(`id="${id}"`)[1].split('</select>')[0].match(/<option value="(\d+)" selected/)[1];
  assert.equal(selected('dfuPacketSize'), '40');
  assert.equal(selected('dfuPrnValue'), '16');
});

for (const packetSize of [40, 60]) {
  test(`${packetSize} byte packets verify the first write and use cumulative PRN CRC across pages`, async () => {
    const rig = transferRig({ prn: 16, packetSize, length: 57108 });
    await rig.transfer();
    assert.deepEqual(rig.received, rig.firmware);
    assert.equal(rig.state.selects.filter(n => n === 1).length, 1);
    assert.equal(rig.state.packets, packetSize === 40 ? 1436 : 962);
    assert.equal(rig.state.receipts, packetSize === 40 ? 84 : 56);
    assert.equal(rig.state.creates.length, 14);
    assert.deepEqual(rig.state.windows, []);
    assert.equal(rig.timers.size, 0);
  });

  for (const truncate of [true, false]) {
    test(`an unsupported ${packetSize} byte probe restarts at 20 bytes with PRN 16 (truncated=${truncate})`, async () => {
      const rig = transferRig({ prn: 16, packetSize, maxWrite: 20, truncate, length: 720 });
      await rig.transfer();
      assert.deepEqual(rig.state.creates, [0, 0]);
      assert.deepEqual(rig.state.sizes, [packetSize, ...Array(36).fill(20)]);
      assert.equal(rig.client.preferredPacketSize, 20);
      assert.equal(rig.client.prn, 16);
      assert.equal(rig.state.delays.at(-1), 8);
      assert.deepEqual(rig.received, rig.firmware);
      assert.equal(rig.state.committed, 720);
    });
  }
}

test('corruption after a valid 40 byte probe still reduces both the packet size and PRN', async () => {
  const rig = transferRig({ prn: 16, packetSize: 40, length: 5200, corruptAt: 105 });
  await rig.transfer();
  assert.deepEqual(rig.state.creates, [0, 4096, 4096]);
  assert.deepEqual(rig.state.windows, [12]);
  assert.equal(rig.client.preferredPacketSize, 20);
  assert.ok(rig.state.delays.at(-1) >= 10);
  assert.deepEqual(rig.received, rig.firmware);
});

test('page PRN timing isolates spikes and sums valid waits across the image', async () => {
  const rig = transferRig({ prn: 16, packetSize: 40, length: 4096 + 640 });
  const waits = [180, 100, 20, 0, 0, 0, 40];
  const wait = rig.client.waitForPrn.bind(rig.client);
  rig.client.waitForPrn = async () => {
    const view = await wait();
    rig.advance(waits.shift());
    return view;
  };
  await rig.transfer();
  const pages = rig.state.logs.filter(line => line.startsWith('written'));
  assert.match(pages[0], /PRN 6 次，平均等待 50\.0 ms，最长 180\.0 ms，≥100 ms 共 2 次/);
  assert.match(pages[1], /PRN 1 次，平均等待 40\.0 ms，最长 40\.0 ms，≥100 ms 共 0 次/);
  assert.match(rig.state.logs.at(-1), /有效 PRN 7 次，累计等待 0\.34 s/);
});

test('permanently broken PRNs stop after three confirmed windows without EXECUTE', async () => {
  const rig = transferRig({ prn: 16, length: 1024, receipt(control) { control.notify(3, []); } });
  await assert.rejects(rig.transfer(), /PRN 连续异常/);
  assert.equal(rig.state.receipts, 3);
  assert.equal(rig.state.committed, 0);
  assert.equal(rig.timers.size, 0);
});

test('recreating an object checks the committed prefix again before writing', async () => {
  const rig = transferRig({ length: 5000, prn: 16, corruptAt: 206 });
  const write = rig.control.writeValue;
  rig.control.writeValue = async bytes => {
    if (bytes[0] === rig.OP.CREATE_DATA[0] && rig.state.creates.length === 2) rig.received[0] ^= 1;
    await write(bytes);
  };
  await assert.rejects(rig.transfer(), /已提交数据与固件不一致/);
  assert.equal(rig.state.committed, 4096);
  assert.equal(rig.state.packets, 205 + 16);
});

test('a persistently incorrect object is retried at most twice and never executed', async () => {
  const rig = transferRig({ prn: 16, wrongCrc: true });
  await assert.rejects(rig.transfer(), /object CRC/);
  assert.deepEqual(rig.state.creates, [0, 0, 0]);
  assert.equal(rig.state.committed, 0);
  assert.equal(rig.state.writes.includes(rig.OP.EXECUTE[0]), false);
});

test('healthy receipts ramp down pacing, a busy write slows it, and page logs stay compact', async () => {
  const rig = transferRig({ prn: 16, length: 8000, busyAt: 170 });
  const progress = [];
  rig.client.addEventListener('progress', event => progress.push(event.currentBytes));
  await rig.transfer();
  assert.equal(rig.state.delays[0], 8);
  assert.equal(Math.min(...rig.state.delays.slice(0, 170)), 4);
  assert.ok(rig.state.delays[170] >= 10);
  assert.ok(rig.state.delays.at(-1) < rig.state.delays[170]);
  assert.equal(rig.state.logs.filter(line => line.includes('written')).length, 2);
  assert.ok(rig.state.logs.length < 10);
  assert.match(rig.state.logs.at(-1), /KiB\/s/);
  assert.equal(progress.at(-1), rig.firmware.length);
  assert.ok(progress.length < rig.state.packets / 2);
  assert.deepEqual(rig.received, rig.firmware);
});

test('20 byte pacing and compatibility mode keep the complete firmware byte-exact', async () => {
  for (const [prn, expectedReceipts, expectedDelay] of [[16, 168, 11816], [12, 237, 28580]]) {
    const rig = transferRig({ prn, length: 57108 });
    await rig.transfer();
    assert.equal(rig.state.packets, 2858);
    assert.equal(rig.state.receipts, expectedReceipts);
    assert.equal(rig.state.delays.reduce((sum, ms) => sum + ms, 0), expectedDelay);
    assert.equal(rig.state.logs.length, 15);
    assert.equal(rig.state.committed, rig.firmware.length);
    assert.deepEqual(rig.received, rig.firmware);
  }
});

for (const prn of [0, 2]) {
  test(`real notification transport completes with stale PRNs interleaved (PRN=${prn})`, async () => {
    const { transfer, firmware, received, state, OP, timers } = transferRig({ prn, stalePrn: true });
    await transfer();
    assert.equal(state.committed, firmware.length);
    assert.deepEqual(received, firmware);
    assert.equal(state.writes.includes(OP.CALCULATE_CHECKSUM[0]), false);
    assert.equal(timers.size, 0);
  });
}

for (const fault of ['wrongOffset', 'wrongCrc']) {
  for (const prn of [0, 2]) {
    test(`real notification transport rejects persistent ${fault} despite stale PRNs (PRN=${prn})`, async () => {
      const { transfer, state, OP, timers } = transferRig({ [fault]: true, prn, stalePrn: true });
      await assert.rejects(transfer(), /object CRC校验失败/);
      assert.equal(state.committed, 0);
      assert.equal(state.writes.includes(OP.EXECUTE[0]), false);
      assert.equal(timers.size, 0, 'invalid progress must not become a response timeout');
    });
  }
}

test('real notification transport executes init and every firmware page with PRN enabled', async () => {
  const { client, crc32, OP, timers } = harness(2);
  client.delayPromise = async () => {};
  const control = characteristic();
  bind(client, control);
  const init = Uint8Array.from({ length: 64 }, (_, i) => i * 3 + 7);
  const firmware = Uint8Array.from({ length: 4096 * 2 + 38 }, (_, i) => (i * 13) ^ (i >>> 8));
  const objects = [null, init, firmware].map(bytes => bytes && ({
    expected: bytes, received: new Uint8Array(bytes.length), offset: 0, committed: 0,
    end: 0, executions: 0, max: bytes === init ? 256 : 4096,
  }));
  let active = 1;
  let packetCount = 0;
  let notifications = 0;
  control.writeValue = async bytes => {
    const opcode = bytes[0];
    if (opcode === OP.SELECT_DATA[0]) {
      active = bytes[1];
      const obj = objects[active];
      control.notify(opcode, [obj.max, obj.offset, crc32(obj.received.slice(0, obj.offset))]);
    } else if (opcode === OP.CREATE_DATA[0]) {
      active = bytes[1];
      const obj = objects[active];
      if (active === 2) assert.equal(objects[1].executions, 1, 'init must execute before data');
      assert.equal(obj.offset, obj.committed, 'previous page must execute before CREATE');
      obj.end = obj.committed + new DataView(bytes.buffer, bytes.byteOffset + 2, 4).getUint32(0, true);
      assert.ok(obj.end <= obj.expected.length);
      packetCount = 0;
      control.notify(opcode);
    } else if (opcode === OP.EXECUTE[0]) {
      const obj = objects[active];
      assert.equal(obj.offset, obj.end);
      assert.deepEqual(obj.received.slice(0, obj.offset), obj.expected.slice(0, obj.offset));
      obj.committed = obj.offset;
      obj.executions++;
      control.notify(opcode);
    } else {
      assert.fail(`unexpected opcode ${opcode}`);
    }
  };
  client.packetChar = {
    properties: { write: true, writeWithoutResponse: false },
    async writeValue(packet) {
      const obj = objects[active];
      const bytes = new Uint8Array(packet);
      assert.ok(obj.offset + bytes.length <= obj.end);
      obj.received.set(bytes, obj.offset);
      obj.offset += bytes.length;
      if (++packetCount % 2 === 0) {
        notifications++;
        control.notify(OP.CALCULATE_CHECKSUM[0], [obj.offset, crc32(obj.received.slice(0, obj.offset))]);
      }
    },
  };
  await client.transfer(init.buffer, 'init', OP.SELECT_COMMAND, OP.CREATE_COMMAND);
  await client.transfer(firmware.buffer, 'firmware', OP.SELECT_DATA, OP.CREATE_DATA);
  assert.equal(objects[1].executions, 1);
  assert.equal(objects[2].executions, 3);
  assert.equal(objects[2].committed, firmware.length);
  assert.ok(notifications > 200);
  assert.equal(timers.size, 0);
});
