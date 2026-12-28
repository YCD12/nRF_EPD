'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const day = 86400;
const start = 1800000000;

function fixture(data = new Map()) {
  let now = start, zone = -480;
  const window = {localStorage: {
    get length() { return data.size; }, key: i => [...data.keys()][i],
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
  }};
  class Clock extends Date {
    static now() { return now * 1000; }
    getTimezoneOffset() { return zone; }
  }
  const context = vm.createContext({window, Date: Clock, queueMicrotask, DataView, Uint8Array, setTimeout, clearTimeout,
    performance: {now: () => (now - start) * 1000},
    document: {getElementById() { return null; }}});
  const reload = () => vm.runInContext(fs.readFileSync(path.join(__dirname, '../html/js/clock_drift.js'), 'utf8'), context);
  reload();
  const connect = (id = 'A', lite = false, fw = '1') => {
    window.ClockDrift.connect({id, name:'same'}, fw, lite);
    return window.ClockDrift;
  };
  const bytes = new Uint8Array(5);
  new DataView(bytes.buffer).setUint32(0, start);
  bytes[4] = 8;
  if (!data.size) {
    const base = connect();
    base.confirm(base.beginSync(bytes));
  }
  function legacy() {
    const key = 'epd.clock.v1.A';
    const value = JSON.parse(data.get(key));
    delete value.total;
    data.set(key, JSON.stringify(value));
  }
  async function burst(at, error = 0, {boot = 42, ppm = 100, id = "A", chip, delays = [80,40,20,60,30], outlier = -1} = {}) {
    const a = window.ClockDrift;
    a.connect({id,name:'same'}, '1', true, true, false, !!chip);
    a.uptime(42);
    a.read(100);
    a.status(false);
    let i = 0;
    now = start + at;
    await a.measure(send => {
      const [token, flag] = send();
      assert.equal(flag, chip ? 1 : undefined);
      const ms = delays[i];
      const packet = new DataView(new ArrayBuffer(26), 3, chip ? 20 : 12);
      packet.setUint8(0, 0xaf);
      packet.setUint8(1, token + 1);
      packet.setUint32(2, boot, true);
      packet.setUint32(6, Math.round((100 + now - start + error + ms / 2000 + (i === outlier ? 10 : 0)) * 128), true);
      packet.setInt16(10, ppm, true);
      if (chip) packet.setBigUint64(12, BigInt(chip), true);
      a.reply(packet);
      packet.setUint8(1, token);
      now += ms / 1000;
      a.reply(packet);
      i++;
      return true;
    });
    return i;
  }
  return {connect, reload, data, report: () => window.ClockDrift.exportReport(), bytes, legacy, burst, advance(seconds, offset = -480) { now = start + seconds; zone = offset; },
    local: start + 28800, record: (id = 'A') => JSON.parse(data.get('epd.clock.v1.' + id))};
}

test('per-device baseline survives reload, ignores duplicate INIT and computes total ppm', () => {
  const f = fixture();
  f.reload();
  f.advance(7 * day + 0.5);
  const a = f.connect();
  a.read(f.local + 7 * day - 30);
  a.read(f.local + 7 * day);
  assert.equal(f.record().rows.length, 1);
  const row = f.record().rows[0];
  assert.equal(row.error, -30);
  assert.equal(row.daily.toFixed(2), '-4.29');
  assert.equal(row.suggestedPpm, -348);
  f.connect('B').read(f.local + 7 * day);
  assert.equal(f.record('B').rows[0].note, '尚无校时基准');
  assert.equal(f.record().rows.length, 1);
});

test('Lite requires valid TIME_STATUS and accepts either notification order', () => {
  const f = fixture();
  f.advance(day + 0.5);
  const a = f.connect('A', true);
  a.read(f.local + day + 10);
  assert.equal(f.record().rows.length, 0);
  a.status(true);
  assert.equal(f.record().rows[0].suggestedPpm, -182);
  f.connect('A', true);
  a.status(false);
  a.read(f.local);
  assert.equal(f.record().base, null);
  assert.equal(f.record().rows[0].note, '设备时间无效');
});

test('silent sync echo, stale ACK and unconfirmed writes cannot supply observations', () => {
  const f = fixture();
  const a = f.connect();
  const pending = a.beginSync(f.bytes);
  a.read(f.local);
  a.disconnect();
  f.connect();
  a.confirm(pending);
  assert.equal(f.record().base, null);
  assert.deepEqual(f.record().rows, []);
});

test('short, reset, zone and firmware changes yield no recommendation', () => {
  for (const [duration, error, zone, fw] of [[3600,2,-480,'1'],[day,-day,-480,'1'],
    [day,0,-420,'1'], [day,0,-480,'2']]) {
    const f = fixture();
    f.advance(duration, zone);
    f.connect('A', false, fw).read(f.local + duration + error);
    assert.equal(f.record().rows[0].suggestedPpm, undefined);
    assert.equal(!!f.record().base, duration === 3600);
  }
});

function segment(f, offset, length, error) {
  f.advance(offset + length + 0.5);
  const a = f.connect();
  a.read(f.local + offset + length + error);
  const end = offset + length + 1;
  f.advance(end);
  new DataView(f.bytes.buffer).setUint32(0, start + end);
  a.confirm(a.beginSync(f.bytes));
  return end;
}

test('four independent syncs add signed errors and weight unequal durations by time', () => {
  const f = fixture();
  let offset = 0;
  for (const [hours, error] of [[2, 2], [4, -3], [8, -5], [10, -4]]) {
    f.reload();
    assert.equal(f.record().total.suggestedPpm, undefined);
    offset = segment(f, offset, hours * 3600, error);
  }
  const {total} = f.record();
  assert.equal(total.count, 4);
  assert.equal(total.elapsed, day + 2);
  assert.equal(total.error, -10);
  assert.equal(total.daily.toFixed(2), '-10.00');
  assert.equal(total.suggestedPpm, -414);
});

test('reconnect without a new baseline replaces overlap, including migrated history', () => {
  const f = fixture();
  for (const hours of [6, 12, 18]) {
    f.advance(hours * 3600 + 0.5);
    f.connect().read(f.local + hours * 3600 + hours);
    if (hours === 12) f.legacy();
    f.reload();
  }
  const {total} = f.record();
  assert.equal(total.count, 1);
  assert.equal(total.elapsed, 64800.5);
  assert.equal(total.error, 18);
  assert.equal(total.suggestedPpm, undefined);
});

test('totals outlive 30 rows, ignore brief syncs and restart on firmware change', () => {
  const f = fixture();
  let offset = segment(f, 0, 10, 1);
  for (let i = 0; i < 48; i++) offset = segment(f, offset, 1800, -1);
  const {total, rows} = f.record();
  assert.equal(rows.length, 30);
  assert.equal(total.count, 48);
  assert.equal(total.error, -48);
  assert.equal(total.elapsed, day + 24);
  f.advance(offset + 600);
  f.connect('A', false, '2').read(f.local + offset + 600);
  assert.equal(f.record().total.count, 0);
});

test('continuous counter cancels intermediate BLE delays and ignores all wall syncs', () => {
  for (const n of [1, 4, 24, 96]) {
    const f = fixture();
    for (let i = 0; i <= n; i++) {
      const seconds = day * i / n;
      const delayMs = i === 0 ? 40 : i === n ? 120 : 10 + (i * 173) % 700;
      f.advance(seconds + delayMs / 1000, i % 2 ? -60 : -480);
      if (i === 1) f.reload();
      const a = f.connect('A', true);
      a.uptime(Math.floor((100 + seconds * (1 - 8 / day)) * 128));
      a.read(f.local + seconds);
      a.status(true);
      a.confirm(a.beginSync(f.bytes));
      a.disconnect();
    }
    const {total} = f.record();
    assert.equal(total.count, n);
    assert.ok(Math.abs(total.elapsed - day - 0.08) < 1e-7);
    assert.ok(Math.abs(total.error + 8.08) < 1e-7);
    assert.equal(total.suggestedPpm, -391);
  }
});

test('short reconnects merge, counter reset and browser jumps break the interval', () => {
  const f = fixture();
  for (const [at, ticks] of [[0, 128], [10, 1408], [70, 9088], [180, 10], [240, 7690], [800, 8100]]) {
    f.advance(at);
    f.connect().uptime(ticks);
  }
  const {total, rows} = f.record();
  assert.equal(total.count, 2);
  assert.equal(total.elapsed, 130);
  assert.equal(total.error, 0);
  assert.match(rows[0].note, /中断/);
});

test('uptime replaces legacy estimates once, never mixes duplicate t= notifications', () => {
  const f = fixture();
  segment(f, 0, day, 5);
  f.advance(day + 30);
  const a = f.connect();
  a.uptime(123);
  a.uptime(456);
  a.read(f.local + day + 30);
  assert.equal(f.record().total.elapsed, 0);
  assert.equal(f.record().total.uptime.ticks, 123);
  assert.equal(f.record().rows.length, 2);
  f.advance(day + 90);
  f.connect().uptime(123 + 60 * 128);
  assert.equal(f.record().total.elapsed, 60);
  assert.equal(f.record().total.error, 0);
});

test('five probes use fastest consistent midpoint, live ppm and session identity', async () => {
  const f = fixture();
  assert.equal(await f.burst(0), 5);
  let t = f.record().total;
  assert.equal(t.uptime.samples, 5);
  assert.ok(Math.abs(t.uptime.rtt - 20) < 0.01);
  assert.ok(Math.abs(t.uptime.at - start * 1000 - 130) < 0.01);
  f.reload();
  await f.burst(day, -8);
  t = f.record().total;
  assert.equal(t.ppmApplied, 100);
  assert.equal(t.suggestedPpm, 7);
  assert.equal(t.count, 1);
  await f.burst(day * 2, -8, {boot:43});
  assert.equal(f.record().total.count, 1);
  assert.match(f.record().rows[0].note, /重启/);
  await f.burst(day * 3, -8, {boot:43,ppm:-220});
  assert.equal(f.record().total.count, 0);
  assert.equal(f.record().total.ppmApplied, -220);
});

test('outliers, missing boot ID and slow responses do not corrupt the baseline', async () => {
  const f = fixture();
  await f.burst(0, 0, {outlier:2});
  const t = f.record().total;
  assert.equal(t.uptime.samples, 4);
  assert.ok(Math.abs(t.uptime.rtt - 30) < 0.01);
  await f.burst(100, 0, {boot:0});
  await f.burst(200, 0, {delays:[100,80,510,510,510]});
  assert.deepEqual(f.record().total, t);
  assert.equal(f.record().rows[0].failed, true);
});

test('a transient jump is checked against the last good anchor across reload', async () => {
  const f = fixture();
  await f.burst(0);
  await f.burst(day);
  await f.burst(2 * day, -5);
  assert.ok(f.record().total.pending);
  assert.equal(f.record().total.error, 0);
  f.reload();
  await f.burst(2 * day + 300);
  assert.equal(f.record().total.pending, undefined);
  assert.equal(f.record().total.error, 0);
  assert.equal(f.record().total.count, 2);
  assert.equal(f.record().rows[0].reviewed, true);
  await f.burst(2 * day + 600, 5);
  await f.burst(2 * day + 900, 5);
  assert.equal(f.record().total.count, 2);
  assert.match(f.record().rows[0].note, /重建/);
});

test('recent coverage survives row pruning and days of frequent connections', async () => {
  const f = fixture();
  for (let i = 0; i <= 124; i++) await f.burst(i * day / 4, -i);
  const {total,rows} = f.record();
  assert.equal(rows.length, 30);
  assert.equal(total.elapsed, 31 * day);
  assert.equal(total.recent.length, 120);
  assert.equal(total.daily, -4);
});

test('clock report includes disconnected devices and distinguishes applied and suggested ppm', async () => {
  const f = fixture();
  await f.burst(0);
  await f.burst(day, 1);
  const ui = f.connect('B12345-private');
  ui.read(f.local);
  ui.disconnect();
  const report = JSON.parse(JSON.stringify(ui.exportReport()));
  assert.equal(report.devices.length, 2);
  assert.equal(JSON.stringify(report).includes('private'), false);
  const first = report.devices.find(d => d.idPrefix === 'A');
  const second = report.devices.find(d => d !== first);
  assert.equal(second.idPrefix, 'B12345');
  assert.equal(second.rows.length, 1);
  assert.deepEqual(first.total, f.record().total);
  assert.equal(first.quality.periods[0].daily, 1);
  assert.equal(first.rows[0].ppmApplied, 100);
  assert.equal(first.rows[0].suggestedPpm, 112);
  assert.equal(first.rows[1].suggestedPpm, undefined);
  assert.equal(first.rows[1].ppmApplied, 100);
});

test('manual offsets use live ppm once and reject stale edits and invalid totals', async () => {
  const controls = {};
  function element() {
    return {
      append() {}, replaceChildren() {}, selectedOptions: [{textContent:'A'}],
      addEventListener(event, fn) { this[event] = fn; },
      get valueAsNumber() { return this.value === '' ? NaN : Number(this.value); },
    };
  }
  const document = {
    getElementById: id => controls[id] ||= element(),
    body: {classList: {contains: () => true}}, createElement: element,
  };
  let value = -320, confirmed = true;
  const requests = [];
  const window = {confirm: () => confirmed, localStorage: {getItem: () => null, setItem() {}}};
  const ctx = vm.createContext({
    document, window, runDeviceOperation: (name, action) => action({}),
    async requestClockTrim(owner, ppm) {
      requests.push(ppm ?? 'read');
      if (ppm !== undefined) value = ppm;
      return {value, factory: -298};
    },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../html/js/clock_drift.js'), 'utf8'), ctx);
  const ui = window.ClockDrift;
  ui.init();
  assert.equal(controls.exportClockDrift.disabled, true);
  ui.connect({id:'A'}, '1', false, false, true);
  assert.equal(controls.exportClockDrift.disabled, false);
  await ui.readTrim({});
  ui.setReady(true);
  const {driftPpm: target, driftOffset: offset, driftSave: save} = controls;
  assert.equal(controls.driftSuggest.disabled, true);
  assert.equal(offset.valueAsNumber, 0);
  offset.value = 1;
  offset.input();
  assert.equal(target.valueAsNumber, -319);
  confirmed = false;
  await save.onclick();
  assert.deepEqual(requests, ['read']);
  confirmed = true;
  await save.onclick();
  assert.deepEqual(requests, ['read','read',-319,'read']);
  assert.equal(offset.valueAsNumber, 0);
  controls.driftMinus.onclick();
  assert.equal(target.valueAsNumber, -320);
  assert.equal(offset.valueAsNumber, -1);
  controls.driftDefault.onclick();
  assert.equal(offset.valueAsNumber, 21);
  assert.equal(value, -319);
  offset.value = -2000;
  offset.input();
  assert.ok(save.disabled);
  target.value = 0;
  target.input();
  assert.equal(offset.valueAsNumber, 319);
  value = -300;
  await save.onclick();
  assert.equal(value, -300);
  assert.equal(target.valueAsNumber, -300);
  assert.equal(offset.valueAsNumber, 0);
  assert.match(controls.driftTrimStatus.textContent, /未写入/);
  assert.deepEqual(requests, ['read','read',-319,'read','read']);
});

test('hardware identity survives browser changes and never merges different chips', async () => {
  const f = fixture();
  await f.burst(0, 0, {chip: 123});
  f.reload();
  await f.burst(3600, 1, {chip: 123, id: 'B'});
  assert.equal(f.report().devices.length, 1);
  assert.equal(f.record().total.elapsed, 3600);
  assert.ok(!JSON.stringify(f.report()).includes('000000000000007b'));
  await f.burst(7200, 2, {chip: 124, id: 'C'});
  assert.equal(f.report().devices.length, 2);
  await f.burst(10800, 3, {chip: 123, id: 'D', boot: 43});
  assert.equal(f.record().total.count, 1);
  assert.equal(f.record().total.uptime.boot, 43);
});

test('a reused browser handle cannot alter another chip on failed or successful identification', async () => {
  const f = fixture();
  await f.burst(0, 0, {chip: 123});
  await f.burst(3600, 1, {chip: 123});
  const previous = f.record();
  await f.burst(7200, 2, {chip: 124, boot: 0, ppm: -58});
  assert.deepEqual(f.record(), previous);
  assert.equal(f.report().devices.length, 1);
  await f.burst(7300, 2, {chip: 124, ppm: -58});
  assert.deepEqual(f.record(), previous);
  const devices = f.report().devices;
  assert.equal(devices.length, 2);
  assert.notEqual(devices[0].idPrefix, devices[1].idPrefix);
  assert.equal(devices[0].total.count, 0);
  assert.equal(devices[0].total.ppmApplied, -58);
});

test('returning to a different browser tab preserves intervening measurements', async () => {
  const f = fixture();
  await f.burst(0, 0, {chip: 123});
  const other = fixture(f.data);
  await other.burst(3600, 1, {chip: 123, id: 'B'});
  await f.burst(7200, 2, {chip: 123, id: 'C'});
  assert.equal(f.record().total.count, 2);
  assert.equal(f.record().total.elapsed, 7200);
  assert.equal(f.record().rows.length, 3);
});

test('old browser histories group only on corroborating boot and counter evidence', async () => {
  const f = fixture();
  await f.burst(0);
  await f.burst(600);
  const original = f.record();
  const recent = f.record();
  for (const r of [...recent.rows, recent.total.uptime, recent.firstProbe]) {
    r.at += 3600000;
    r.ticks += 3600 * 128;
  }
  f.data.set('epd.clock.v1.B', JSON.stringify(recent));
  const extra = structuredClone(original);
  extra.total.uptime.ticks += 100000;
  f.data.set('epd.clock.v1.C', JSON.stringify(extra));
  f.reload();
  await f.burst(7200, 0, {id:'B'});
  const devices = f.report().devices;
  assert.equal(devices.length, 2);
  const merged = devices.find(d => d.idPrefix === 'B');
  assert.equal(merged.rows.length, 5);
  assert.equal(merged.history[0].elapsed, 600);
  assert.equal(merged.total.elapsed, 3600);
  assert.deepEqual(f.record(), original);
});

test('preview gates, outer endpoint bounds and history across calibration changes', async () => {
  const f = fixture();
  await f.burst(0);
  for (const [time,stage] of [[60,undefined],[1800,'初步预估'],[21600,'参考预估'],[day,'正式建议'],[day*3,'稳定性评估'],[day*7,'长期建议']]) {
    await f.burst(time, time/day);
    const {estimate,total} = f.report().devices[0];
    assert.equal(estimate?.stage, stage);
    assert.equal(total.ppm, undefined);
    assert.equal(total.suggestedPpm, time < day ? undefined : 112);
    assert.equal(total.adjustmentPpm, time < day ? undefined : 12);
    if (estimate) assert.ok(Math.abs(estimate.uncertainty*time/day - 0.0278125) < 0.0001);
  }
  await f.burst(day*8, 7, {ppm:112});
  const {total,history} = f.record();
  assert.equal(total.count, 0);
  assert.equal(history.length, 1);
  assert.equal(history[0].ppmApplied, 100);
  assert.equal(history[0].elapsed, day*7);
  assert.equal(history[0].daily, 1);
});

test('old short records lose false suggestions and recover past periods', async () => {
  const f = fixture();
  f.data.set('epd.clock.v1.A', JSON.stringify({total:{firmware:'1',ppmApplied:-58,ppm:-58,count:1,elapsed:600,error:0},
    rows:[{boot:1,ppm:-58,at:90000000},{boot:1,at:86400000,ppm:-58,daily:20.73,elapsed:day,error:20.73},
      {boot:1,at:0,ppm:-298}]}));
  f.reload();
  await f.burst(0, 0, {ppm:-58});
  const {history,total,rows} = f.record();
  assert.equal(history[0].ppmApplied,-298);
  assert.equal(history[0].daily,20.73);
  assert.equal(rows[2].adjustmentPpm,240);
  assert.equal(total.suggestedPpm,undefined);
  assert.equal(total.ppm,undefined);
});
