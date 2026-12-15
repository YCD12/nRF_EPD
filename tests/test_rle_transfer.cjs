// RLE-compressed image transfer integration tests.
//
// Firmware advertises RLE support after INIT with the notification string
// "mtu=<n> rle=1" (old firmware sends only "mtu=<n>"). The transfer layer then
// compresses each WRITE_BLOCK payload independently and sets block-header
// total bit15 only when the compressed stream is smaller than the raw chunk;
// CRC covers the bytes actually placed on the wire. Old firmware must stay on
// the raw path, so both paths are covered here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const RleCodec = require('../html/js/rle.js');
const RLE_SOURCE = fs.readFileSync(path.join(__dirname, '../html/js/rle.js'), 'utf8');
const MAIN_SOURCE = fs.readFileSync(path.join(__dirname, '../html/js/main.js'), 'utf8');
const TRANSFER_SOURCE = fs.readFileSync(path.join(__dirname, '../html/js/ble_transfer.js'), 'utf8');

// Same minimal vm scaffolding as tests/test_ble_lifecycle.cjs: main.js provides
// the command constants/notify plumbing, ble_transfer.js the CRC block sender.
function setup() {
  const elements = new Map();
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
  vm.runInContext(MAIN_SOURCE, context);
  vm.runInContext(TRANSFER_SOURCE, context);
  vm.runInContext(RLE_SOURCE, context);
  vm.runInContext('addLog = () => {}; gattServer = {connected: true}; epdCharacteristic = {};', context);
  return { context, elements, run: code => vm.runInContext(code, context) };
}

function advertiseMtu(run, message) {
  const bytes = Array.from(Buffer.from(message, 'utf8'));
  run(`handleNotify(new DataView(Uint8Array.from([${bytes}]).buffer))`);
}

// Independent CRC16-CCITT implementation (poly 0x8408, init 0xFFFF) matching the
// firmware/web transfer path, used to validate the 0x30 packet trailer.
function referenceCrc16(bytes) {
  let crc = 0xFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc & 1) ? (crc >>> 1) ^ 0x8408 : crc >>> 1;
  }
  return crc & 0xFFFF;
}

// Packet: [0x30][block_id L][block_id H][total L][total H (bit15=RLE)][cfg]
//         [payload...][crc L][crc H]
function parseBlockPacket(bytes) {
  const payload = bytes.slice(6, bytes.length - 2);
  const totalField = bytes[3] | (bytes[4] << 8);
  return {
    blockId: bytes[1] | (bytes[2] << 8),
    totalBlocks: totalField & 0x7FFF,
    rle: (totalField & 0x8000) !== 0,
    packetLength: bytes.length,
    payload: Uint8Array.from(payload),
    crc: bytes[6 + payload.length] | (bytes[7 + payload.length] << 8),
  };
}

// Send one layer through BleTransfer and return the captured GATT writes.
async function runRleLayer({ data, advertise = null, retryFirst = false, slowStart = false } = {}) {
  const state = setup();
  const { context, run } = state;
  const packets = [];
  context.imageData = data;
  context.retryFirst = retryFirst;
  context.slowStart = slowStart;
  const waits = [];
  context.capture = (bytes, withResponse) => packets.push({ bytes: Array.from(bytes), withResponse });
  context.setTimeout = (callback, delay) => {
    waits.push(delay);
    return setTimeout(callback, Math.min(delay, 10));
  };
  if (advertise !== null) advertiseMtu(run, advertise);
  run(`bleDevice = {gatt:{connected:true}}; BleTransfer.logLevel = 0; BleTransfer.BATCH_DELAY_MS = 0;
    document.getElementById('interleavedcount').value = 100;
    let resets = 0;
    epdCharacteristic = {
      writeValueWithResponse: async data => {
        capture(data, true);
        if (data[0] === EpdCmd.RESET_TRANSFER) resets++;
        if (slowStart && resets <= 2 && data[0] === EpdCmd.WRITE_BLOCK)
          BleTransfer.handleNotification(Uint8Array.of(0xa0, 0, 0, 3));
        if (data[0] === EpdCmd.QUERY_STATUS) {
          const total = BleTransfer.expectedBlocks;
          const received = retryFirst && resets === 1 ? total - 1 : total;
          BleTransfer.handleNotification(Uint8Array.of(
            0xa1, total, total >> 8, received, received >> 8, BleTransfer.sessionId, 1));
        }
      },
      writeValueWithoutResponse: async data => capture(data, false),
    };`);
  const ok = await run('BleTransfer.sendImageWithResume(imageData, "bw")');
  return {
    ...state, ok, packets, waits,
    blocks: packets.filter(packet => packet.bytes[0] === run('EpdCmd.WRITE_BLOCK'))
      .map(packet => packet.bytes),
  };
}

test('a slow panel gets one full BUSY window before the final retry', async () => {
  const {ok, waits, blocks} = await runRleLayer({data: Uint8Array.of(1), slowStart: true});
  assert.ok(ok);
  assert.equal(waits.filter(ms => ms === 1000).length, 1);
  assert.equal(blocks.length, 3);
  assert.deepEqual(blocks[0], blocks[2]);
});

test('rle.js is loaded as window.RleCodec in the page context', () => {
  const { run } = setup();
  assert.equal(run('typeof window.RleCodec.encodeBlock'), 'function');
  assert.equal(run('typeof BleTransfer.getRleCodec().decode'), 'function');
});

test('without the rle=1 capability every block stays raw (total bit15 clear)', async () => {
  const data = new Uint8Array(500).fill(0x00);
  const { ok, blocks, run } = await runRleLayer({ data, advertise: 'mtu=244' });
  assert.equal(ok, true);
  assert.equal(blocks.length, 3);
  assert.equal(run('BleTransfer.rleSupported'), false, 'plain "mtu=<n>" disables RLE');
  blocks.forEach((bytes, index) => {
    const info = parseBlockPacket(bytes);
    const raw = data.slice(index * 236, Math.min((index + 1) * 236, data.length));
    assert.equal(info.blockId, index);
    assert.equal(info.totalBlocks, 3);
    assert.equal(info.rle, false, `block ${index}: no capability -> raw`);
    assert.equal(info.packetLength, 8 + raw.length);
    assert.deepEqual(Array.from(info.payload), Array.from(raw));
    assert.equal(info.crc, referenceCrc16(raw));
  });
});

test('rle=1 capability compresses flat blocks and sets total bit15 with a valid CRC', async () => {
  const data = new Uint8Array(500).fill(0xff);
  const { ok, blocks, run } = await runRleLayer({ data, advertise: 'mtu=244 rle=1' });
  assert.equal(ok, true);
  assert.equal(run('BleTransfer.rleSupported'), true);
  assert.equal(blocks.length, 3);
  let savedBytes = 0;
  blocks.forEach((bytes, index) => {
    const info = parseBlockPacket(bytes);
    const raw = data.slice(index * 236, Math.min((index + 1) * 236, data.length));
    assert.equal(info.blockId, index);
    assert.equal(info.totalBlocks, 3, 'bit15 must be masked out of the real block count');
    assert.equal(info.rle, true, `block ${index}: flat data must use RLE`);
    assert.ok(info.payload.length * 4 < raw.length, `block ${index}: ${info.payload.length}B vs ${raw.length}B raw`);
    assert.equal(info.packetLength, 8 + info.payload.length, 'total packet length matches payload');
    assert.equal(info.crc, referenceCrc16(info.payload), 'CRC covers the compressed payload');
    assert.deepEqual(Array.from(RleCodec.decode(info.payload)), Array.from(raw), 'block decodes to its raw bytes');
    savedBytes += raw.length - info.payload.length;
  });
  assert.ok(savedBytes > 400, `compressed payload substantially smaller (saved ${savedBytes}B)`);
  // Progress/speed statistics stay in raw-byte semantics, not wire bytes.
  assert.equal(run('BleTransfer.transferStats.bytesSent'), data.length, 'bytesSent counts raw bytes');
  assert.equal(run('BleTransfer.transferStats.blocksSent'), blocks.length);
});

test('mixed data falls back to raw per block when compression does not shrink it', async () => {
  const data = new Uint8Array(48).fill(0xff);
  for (let i = 0; i < 12; i++) data[i] = 0x10 + i; // 12 distinct bytes need 13B when encoded
  const { ok, blocks, run } = await runRleLayer({ data, advertise: 'mtu=20 rle=1' });
  assert.equal(ok, true);
  assert.equal(run('BleTransfer.rleSupported'), true);
  assert.equal(blocks.length, 2);
  const infos = blocks.map(parseBlockPacket);
  assert.deepEqual(infos.map(info => info.rle), [false, true], 'only compressible blocks set bit15');
  infos.forEach((info, index) => {
    const raw = index === 0 ? data.subarray(0, 12) : data.subarray(12);
    assert.equal(info.blockId, index);
    assert.equal(info.totalBlocks, 2);
    assert.ok(info.packetLength <= 20);
    assert.equal(info.crc, referenceCrc16(info.payload));
    if (info.rle) {
      assert.ok(info.payload.length < raw.length);
      assert.deepEqual(Array.from(RleCodec.decode(info.payload)), Array.from(raw));
    } else {
      assert.equal(info.payload.length, raw.length);
      assert.deepEqual(Array.from(info.payload), Array.from(raw), 'incompressible block keeps raw bytes');
    }
  });
});

test('a flat 800x480 layer fits in 20-byte GATT writes with bounded expansion and valid CRC', async () => {
  const data = new Uint8Array(48000).fill(0xff);
  const { ok, blocks, run } = await runRleLayer({ data, advertise: 'mtu=20 rle=1' });
  assert.equal(ok, true);
  assert.equal(blocks.length, 204);
  let offset = 0;
  blocks.forEach((bytes, index) => {
    const info = parseBlockPacket(bytes);
    const raw = RleCodec.decode(info.payload);
    assert.equal(info.blockId, index);
    assert.equal(info.totalBlocks, 204);
    assert.ok(info.rle && info.packetLength <= 20);
    assert.ok(raw.length > 0 && raw.length <= 236);
    assert.equal(info.crc, referenceCrc16(info.payload));
    assert.deepEqual(raw, data.subarray(offset, offset + raw.length));
    offset += raw.length;
  });
  assert.equal(offset, data.length);
  assert.equal(run('BleTransfer.transferStats.bytesSent'), data.length);
});

test('a whole-layer retry uses the same mixed packet boundaries and bytes', async () => {
  const data = new Uint8Array(320).fill(0xff);
  data.set(Uint8Array.from({ length: 12 }, (_, i) => i));
  const { ok, blocks, packets } = await runRleLayer({
    data, advertise: 'mtu=20 rle=1', retryFirst: true,
  });
  assert.equal(ok, true);
  assert.equal(packets.filter(({ bytes }) => bytes[0] === 0x32).length, 2);
  assert.equal(blocks.length, 6);
  assert.deepEqual(blocks.slice(0, 3), blocks.slice(3));
});

test('an incompressible layer over 512 blocks is rejected before any GATT write', async () => {
  const { context, run } = setup();
  context.imageData = Uint8Array.from({ length: 512 * 12 + 1 }, (_, i) => i & 0xff);
  advertiseMtu(run, 'mtu=20 rle=1');
  run('bleDevice = {gatt:{connected:true}}; let writes = 0; write = async () => { writes++; return false; };');
  await assert.rejects(run('BleTransfer.sendImageWithResume(imageData, "bw")'), /超过512/);
  assert.equal(run('writes'), 0);
});

test('RLE capability is cleared by connection reset and by transfer module init', () => {
  const { run } = setup();
  advertiseMtu(run, 'mtu=244 rle=1');
  assert.equal(run('BleTransfer.rleSupported'), true);
  run('resetVariables()');
  assert.equal(run('BleTransfer.rleSupported'), false, 'disconnect/reset clears the capability');
  advertiseMtu(run, 'mtu=244 rle=1');
  assert.equal(run('BleTransfer.rleSupported'), true);
  run('BleTransfer.init()');
  assert.equal(run('BleTransfer.rleSupported'), false, 'init() clears the capability');
  advertiseMtu(run, 'mtu=244');
  assert.equal(run('BleTransfer.rleSupported'), false, 'old firmware mtu-only notification keeps RLE off');
});

test('reported small lengths use actual layer plans, including RLE at the default length', async () => {
  const { run } = setup();
  assert.equal(await run('waitForNegotiatedMtu(0)'), false);
  for (const [length, bytes, blocks] of [[38,15000,500], [64,15000,268], [102,48000,511]]) {
    advertiseMtu(run, 'mtu=' + length);
    assert.equal(await run('waitForNegotiatedMtu(0)'), true);
    assert.equal(run('BleTransfer.planLayer(new Uint8Array(' + bytes + '), "bw").length'), blocks);
  }
  advertiseMtu(run, 'mtu=20 rle=1');
  assert.equal(await run('waitForNegotiatedMtu(0)'), true);
  assert.equal(run('BleTransfer.planLayer(new Uint8Array(48000).fill(255), "bw").length'), 204);
  run('resetVariables()');
  assert.equal(await run('waitForNegotiatedMtu(0)'), false);
});
