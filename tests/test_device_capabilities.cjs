'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '../html/js', name), 'utf8');

function fixture() {
  const elements = new Map(), logs = [], writes = [];
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      value: id === 'epddriver' ? '07' : id === 'rgbTimeout' ? 0 : 20, style: {}, childNodes: [],
      classList: {toggle() {}, remove() {}},
    });
    return elements.get(id);
  };
  const context = vm.createContext({
    console, Uint8Array, DataView, TextEncoder, TextDecoder, URL, URLSearchParams,
    setTimeout, clearTimeout, Date, performance, Promise, window: {},
    document: {readyState:'test', getElementById:element, querySelectorAll:()=>[], addEventListener() {}},
    record: message => logs.push(message), capture: packet => writes.push(Array.from(packet)),
  });
  const run = code => vm.runInContext(code, context);
  run(read('main.js'));
  run(`addLog=record; gattServer={connected:true}; bleDevice={gatt:{connected:true}};
    epdCharacteristic={writeValueWithResponse:async packet=>capture(packet)};`);
  const identity = bytes => {
    context.identity = new DataView(Uint8Array.from(bytes).buffer);
    run('applyDeviceIdentity(identity); updateButtonStatus()');
  };
  return {run, context, element, logs, writes, identity};
}

test('RGB switches require advertised support and commit only the acknowledged mask', async () => {
  const f = fixture();
  f.identity([0x21, 1, 0x1b, 0x7f, 4]);
  assert.equal(f.element('rgbLedControls').hidden, true);
  assert.equal(f.run('devicePacketSupported([0x94, 1, 1])'), false);
  f.identity([0x21, 1, 0x1b, 0x7f, 4, 1]);
  assert.equal(f.element('rgbLedControls').hidden, false);
  assert.equal(f.run('deviceIsLite420BW()'), true);
  f.run(`let ledResult = 0;
    epdCharacteristic.writeValueWithResponse = async data => {
      capture(data);
      handleNotify(new DataView(Uint8Array.of(0xAB, data[2], ledResult, data[0]).buffer));
    };`);
  assert.equal(await f.run('toggleRgbLed(1)'), true);
  assert.equal(await f.run('toggleRgbLed(4)'), true);
  f.run('ledResult = 2');
  assert.equal(await f.run('toggleRgbLed(2)'), false);
  assert.deepEqual(f.writes.map(data => data.slice(0, 2)), [[0x94, 1], [0x94, 5], [0x94, 7]]);
  assert.equal(f.run('rgbLedMask'), 5);
  f.run('disconnect()');
  assert.equal(f.run('rgbLedMask'), 0);
  assert.equal(f.element('rgbLedControls').hidden, true);
});

test('PWM uses negotiated commands, preserves the ACK token and turns off at zero brightness', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 1]);
  assert.equal(f.element('rgbPwmControls').hidden, true);
  await f.run('applyRgbColor(false)');
  assert.equal(f.writes.length, 0);
  f.identity([0x21, 1, 3, 0x7e, 255, 3]);
  assert.equal(f.element('rgbPwmControls').hidden, false);
  f.run(`epdCharacteristic.writeValueWithResponse = async data => {
    capture(data);
    handleNotify(new DataView(Uint8Array.of(0xAB, data[2], 0, data[0]).buffer));
  }`);
  f.element('rgbColor').value = '#ff8000';
  f.element('rgbBrightness').value = 50;
  assert.equal(await f.run('applyRgbColor(false)'), true);
  assert.equal(await f.run('applyRgbColor(true)'), true);
  assert.equal(f.run('rgbLedMask'), 3);
  f.element('rgbBrightness').value = 0;
  await f.run('applyRgbColor(true)');
  assert.deepEqual(f.writes, [[148, 8, 1, 128, 64, 0], [148, 9, 2, 128, 64, 0], [148, 0, 3]]);
});

test('RGB timers pause for transfers, stop on manual selection, timeout or disconnect', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 1]);
  f.run(`setTimeout = (fn, ms) => ({fn, ms}); clearTimeout = t => {if(t) t.cancelled = true};
    epdCharacteristic.writeValueWithResponse = async data => {
      capture(data);
      handleNotify(new DataView(Uint8Array.of(0xAB, data[2], 0, data[0]).buffer));
    }`);
  f.element('rgbTimeout').value = 10;
  await f.run("startRgbEffect('cycle')");
  await f.run("const busy = DeviceOperations.begin('image'); rgbEffect.timer.fn()");
  assert.equal(f.writes.length, 1);
  f.run('DeviceOperations.end(busy)');
  for (let i = 0; i < 6; ++i) await f.run('rgbEffect.timer.fn()');
  assert.deepEqual(f.writes.map(d => d[1]), [1,3,2,6,4,5,7]);
  await f.run('setRgbLed(6)');
  assert.equal(f.run('rgbEffect'), null);
  await f.run("startRgbEffect('blink')");
  await f.run('rgbEffect.timer.fn()');
  await f.run('rgbEffect.timer.fn()');
  assert.deepEqual(f.writes.slice(-3).map(d => d[1]), [6,0,6]);
  assert.equal(f.run('rgbOffTimer.ms'), 10000);
  await f.run('rgbOffTimer.fn()');
  assert.equal(f.writes.at(-1)[1], 0);
  assert.equal(f.run('rgbEffect'), null);
  await f.run("startRgbEffect('cycle')");
  f.run('const pending = [rgbEffect.timer, rgbOffTimer]; disconnect()');
  assert.equal(f.run('pending.every(t => t.cancelled)'), true);
});

test('OFF stays clickable during a frame, stops scheduling and sends once after the ACK', async () => {
  for (const start of ["startRgbEffect('cycle')", "startRgbEffect('blink')", "applyRgbColor(true)", "setRgbLed(4)"]) {
    const f = fixture();
    const off = f.element('rgbOff');
    Object.assign(off, {id:'rgbOff', dataset:{}});
    f.context.document.querySelectorAll = selector => selector === '#rgbLedControls button' ? [off] : [];
    f.element('rgbColor').value = '#00ff00';
    f.element('rgbTimeout').value = 30;
    f.identity([0x21, 1, 3, 0x7e, 255, 7]);
    f.run(`let ack;
      epdCharacteristic.writeValueWithResponse = async data => {
        capture(data);
        ack = () => handleNotify(new DataView(Uint8Array.of(0xAB,data[2],0,data[0]).buffer));
        if (!data[1]) ack();
      }`);
    const frame = f.run(start);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(off.disabled, false);
    const stop = f.run('setRgbLed(0)');
    assert.equal(f.run('setRgbLed(0)'), stop);
    assert.equal(f.run('rgbEffect'), null);
    assert.equal(f.element('rgbStatus').textContent, '等待关灯');
    assert.equal(f.writes.length, 1);
    f.run('ack()');
    await frame;
    assert.equal(await stop, true);
    assert.equal(f.writes.length, 2);
    assert.equal(f.writes[1][1], 0);
    assert.equal(f.run('rgbOffTimer'), null);
    assert.equal(f.element('rgbStatus').textContent, '已关闭');
    assert.equal(off.disabled, false);
  }
});

test('selecting a color retires the old timeout before waiting for the next ACK', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 7]);
  f.element('rgbTimeout').value = 10;
  f.run(`setTimeout=(fn,ms)=>({fn,ms}); clearTimeout=t=>{if(t)t.cancelled=true};
    let ack;
    epdCharacteristic.writeValueWithResponse=async data=>{
      capture(data);
      ack=()=>handleNotify(new DataView(Uint8Array.of(0xAB,data[2],0,data[0]).buffer));
      if(data[1]!==4)ack();
    }`);
  await f.run('setRgbLed(1)');
  const blue = f.run('const oldTimer=rgbOffTimer; setRgbLed(4)');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.run('oldTimer.cancelled'), true);
  f.run('ack()');
  assert.equal(await blue, true);
  assert.deepEqual(f.writes.map(d => d[1]), [1,4]);
  assert.equal(f.run('rgbOffTimer.ms'), 10000);
  await f.run('rgbOffTimer.fn()');
  assert.equal(f.writes.at(-1)[1], 0);
});

test('queued OFF is cancelled when the connection changes during an upload', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 7]);
  const stop = f.run("const upload=DeviceOperations.begin('image'); setRgbLed(0)");
  f.run('disconnect(); DeviceOperations.end(upload)');
  assert.equal(await stop, false);
  assert.equal(f.run('rgbOffRequest'), null);
  assert.equal(f.writes.length, 0);
});

test('blink keeps the selected channels in dark frames and retries failed OFF only once', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 1]);
  f.run(`setTimeout = fn => ({fn}); clearTimeout = () => {};
    let failures = 0;
    epdCharacteristic.writeValueWithResponse = async data => {
      capture(data);
      handleNotify(new DataView(Uint8Array.of(0xAB, data[2], failures-- > 0 ? 2 : 0, data[0]).buffer));
    }`);
  await f.run('setRgbLed(2)');
  await f.run("startRgbEffect('blink')");
  await f.run('rgbEffect.timer.fn()');
  assert.equal(f.run('rgbLedMask'), 0);
  await f.run('toggleRgbLed(1)');
  assert.equal(f.run('rgbLedMask'), 3);
  await f.run("startRgbEffect('blink')");
  await f.run('failures=1; rgbEffect.timer.fn()');
  assert.deepEqual(f.writes.slice(-3).map(d => d[1]), [3,0,0]);
  assert.equal(f.run('rgbEffect'), null);
  assert.equal(f.element('rgbStatus').textContent, '已关闭');
  await f.run('setRgbLed(4)');
  const before = f.writes.length;
  assert.equal(await f.run('failures=3; setRgbLed(0)'), false);
  assert.equal(f.writes.length, before+2);
  assert.equal(f.element('rgbStatus').textContent, '状态未确认');
  assert.equal(f.run('rgbLedMask'), 4);
  f.identity([0x21, 1, 3, 0x7e, 255, 7]);
  f.element('rgbTimeout').value = 10;
  await f.run('changeRgbTimeout()');
  assert.equal(f.writes.length, before+2);
  assert.equal(f.run('rgbUnconfirmed'), true);
});

test('RGB timeout warns for the actual idle limit, including always-on', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 7]);
  f.run('applyLiteIdleTimeout(120)');
  const hint = f.element('rgbTimerHint');
  assert.match(hint.textContent, /120 秒/);
  f.element('rgbTimeout').value = 30;
  await f.run('changeRgbTimeout()');
  assert.doesNotMatch(hint.textContent, /提前/);
  f.element('rgbTimeout').value = 300;
  await f.run('changeRgbTimeout()');
  assert.match(hint.textContent, /120 秒/);
  f.run('applyLiteIdleTimeout(0)');
  assert.doesNotMatch(hint.textContent, /提前/);
});

test('clock rollback cannot extend an effect and protection cancels scheduled frames', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 7]);
  f.element('rgbTimeout').value = 10;
  f.run(`let wall=10000000, mono=0;
    globalThis.Date={now:()=>wall}; performance={now:()=>mono};
    setTimeout=fn=>({fn}); clearTimeout=()=>{};
    epdCharacteristic.writeValueWithResponse=async data=>{
      capture(data);
      handleNotify(new DataView(Uint8Array.of(0xAB,data[2],0,data[0]).buffer));
    }`);
  await f.run("startRgbEffect('cycle')");
  await f.run('wall-=3600000; mono+=3500; rgbEffect.timer.fn()');
  assert.deepEqual(f.writes.at(-1).slice(-2), [7,0]);
  f.run('const frame=rgbEffect.timer; handleNotify(new DataView(Uint8Array.of(0xAE,0x94).buffer))');
  await f.run('frame.fn()');
  assert.equal(f.writes.length, 2);
  assert.equal(f.run('rgbOffTimer'), null);
  assert.equal(f.element('rgbStatus').textContent, '已关闭');
});

test('protection following rejected LED ACK supersedes retries before write resolves', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 7]);
  f.run(`epdCharacteristic.writeValueWithResponse=async data=>{
    capture(data);
    handleNotify(new DataView(Uint8Array.of(0xAB,data[2],2,data[0]).buffer));
    handleNotify(new DataView(Uint8Array.of(0xAE,0x94).buffer));
  }`);
  await f.run("startRgbEffect('blink')");
  assert.equal(f.writes.length, 1);
  assert.equal(f.run('rgbUnconfirmed'), false);
  assert.equal(f.element('rgbStatus').textContent, '已关闭');
  assert.match(f.element('status').innerHTML, /保护关灯/);
});

test('device timer carries LE16 seconds, can be cancelled, and never extends an effect', async () => {
  const f = fixture();
  f.identity([0x21, 1, 3, 0x7e, 255, 7]);
  f.run(`let now = 1000000;
    globalThis.Date = { now: () => now };
    setTimeout = (fn, ms) => ({fn, ms}); clearTimeout = () => {};
    epdCharacteristic.writeValueWithResponse = async data => {
      capture(data);
      handleNotify(new DataView(Uint8Array.of(0xAB, data[2], 0, data[0]).buffer));
    }`);
  f.element('rgbTimeout').value = 300;
  assert.equal(await f.run('setRgbLed(5)'), true);
  assert.deepEqual(f.writes[0], [0x94, 5, 1, 44, 1]);
  f.element('rgbTimeout').value = 0;
  await f.run('changeRgbTimeout()');
  assert.deepEqual(f.writes[1], [0x94, 5, 2]);
  f.element('rgbColor').value = '#ff8000';
  f.element('rgbBrightness').value = 50;
  f.element('rgbTimeout').value = 10;
  await f.run('applyRgbColor(true)');
  assert.deepEqual(f.writes[2], [0x94, 9, 3, 128, 64, 0, 10, 0]);
  await f.run("startRgbEffect('cycle')");
  await f.run('now += 3500; rgbEffect.timer.fn()');
  assert.deepEqual(f.writes.at(-1), [0x94, 3, 5, 7, 0]);
  await f.run('now += 8500; rgbEffect.timer.fn()');
  assert.deepEqual(f.writes.at(-1), [0x94, 0, 6]);
  assert.equal(f.run('rgbEffect'), null);
  f.run('disconnect()');
  assert.equal(f.run('rgbTimerSupported'), false);
});

test('both Lite screen profiles enable calendar upload only after negotiating record 6', async () => {
  for (const identity of [[0x21, 1, 3, 0x7e], [0x21, 1, 0x1b, 0x7f]]) {
    const f = fixture();
    f.identity(identity);
    const check = 'devicePacketSupported([0x27, 0, 6, 1, 1])';
    assert.equal(f.run(check), false);
    f.run(`holidayRequest = async () => {
      const reply = new Uint8Array(20);
      reply[19] = 2;
      return reply;
    };`);
    await f.run('loadHolidayStatus({})');
    assert.equal(f.run(check), true);
    f.run('disconnect()');
    assert.equal(f.run(check), false);
  }
});

test('same version identifies lite/full by product bits and restores controls across reconnect', () => {
  const f=fixture();
  f.identity([0x21,1,3,0x7e]);
  assert.equal(f.element('firmwareProfile').innerText,'Lite 精简版');
  for(const id of ['clockmodebutton','legacyclockbutton','todocalendarmodebutton','todofullmodebutton']) {
    assert.equal(f.element(id).style.display,'none'); assert.equal(f.element(id).disabled,true);
  }
  assert.equal(f.element('liteHolidaySettings').hidden,false);
  assert.equal(f.element('liteBroadcastSettings').hidden,false);
  assert.equal(f.run('deviceWorkspaceAvailable("externalResources")'),false);
  f.run('disconnect()');
  assert.equal(f.element('firmwareProfile').innerText,'—');
  assert.equal(f.run('deviceWorkspaceAvailable("externalResources")'),true);
  f.run('gattServer={connected:true}; epdCharacteristic={};');
  f.identity([0x21,1,0xff,0x10]);
  assert.equal(f.element('firmwareProfile').innerText,'Full 完整版');
  assert.equal(f.element('clockmodebutton').style.display,'');
  assert.equal(f.element('legacyclockbutton').style.display,'inline-block');
  assert.equal(f.element('todofullmodebutton').disabled,false);
  assert.equal(f.element('liteHolidaySettings').hidden,true);
  assert.equal(f.run('deviceWorkspaceAvailable("externalResources")'),true);
});

test('4.2 Lite allows only fullscreen TODO and internal personal records', () => {
  const f = fixture();
  f.identity([0x21, 1, 0x1b, 0x7f]);
  assert.equal(f.run('deviceWorkspaceAvailable("todoWorkspace")'), true);
  assert.equal(f.run('deviceModeSupported(4)'), false);
  assert.equal(f.run('deviceModeSupported(5)'), true);
  assert.equal(f.run('devicePacketSupported([0x27,2,4,1,1])'), true);
  assert.equal(f.run('devicePacketSupported([0x27,2,5,1,1])'), true);
  assert.equal(f.run('devicePacketSupported([0x24,0])'), false);
  assert.equal(f.run('devicePacketSupported([0x24,2])'), true);
  assert.equal(f.run('devicePacketSupported([0x26,6])'), false);
  f.identity([0x21, 1, 0xff, 0x10]);
  assert.equal(f.run('deviceModeSupported(4)'), true);
  assert.equal(f.run('devicePacketSupported([0x27,2,5,1,1])'), false);
});

test('4.2 BW keeps the Lite 4.2 capabilities and applies the reported black/white model', () => {
  const f = fixture();
  f.identity([0x21, 1, 0x1b, 0x7f, 0x04]);
  assert.equal(f.element('firmwareProfile').innerText, 'Lite · 4.2 寸 SSD1619 黑白');
  assert.equal(f.run('deviceIsLite420() && deviceIsLite420BW()'), true);
  assert.equal(f.run('deviceModeSupported(5) && deviceUsesLitePersonal(4)'), true);
  f.element('epddriver').options = [{value: '02'}, {value: '04'}];
  assert.equal(f.run('applyDriverCodeFromConfig([0, 0, 0, 0, 0, 0, 0, 0xff])'), true);
  assert.equal(f.element('epddriver').value, '04');
  f.identity([0x21, 1, 0x1b, 0x7f]);
  assert.equal(f.run('deviceIsLite420BW()'), false);
});

test('Lite negotiates timed TODO without changing either panel identity', async () => {
  for (const [identity, compact] of [[[0x21, 1, 3, 0x7e], false], [[0x21, 1, 0x1b, 0x7f], true]]) {
    const f = fixture();
    f.identity(identity);
    assert.equal(f.run('deviceSupportsLiteTimedTodo()'), false);
    assert.equal(f.run('deviceUsesLiteTodo16px()'), false);
    assert.equal(f.run('devicePacketSupported([0x27,2,5,1,1])'), compact);
    f.run(`holidayRequest = async () => {
      const reply = new Uint8Array(20);
      reply[19] = 6;
      return reply;
    };`);
    await f.run('loadHolidayStatus({})');
    f.run('updateButtonStatus()');
    assert.equal(f.run('deviceIsLite420()'), compact);
    assert.equal(f.run('deviceWorkspaceAvailable("todoWorkspace")'), true);
    assert.equal(f.element('todofullmodebutton').disabled, false);
    assert.equal(f.run('deviceModeSupported(4)'), false);
    assert.equal(f.run('deviceModeSupported(5)'), true);
    assert.equal(f.run('devicePacketSupported([0x27,2,4,1,1])'), compact);
    assert.equal(f.run('devicePacketSupported([0x27,2,5,1,1])'), true);
    assert.equal(f.run('deviceUsesLiteTodo16px()'), false);
    f.run(`holidayRequest = async () => {
      const reply = new Uint8Array(20);
      reply[19] = 22;
      return reply;
    };`);
    await f.run('loadHolidayStatus({})');
    assert.equal(f.run('deviceUsesLiteTodo16px()'), compact);
    assert.equal(f.run('deviceUsesLiteTodoCalendarFont()'), false);
    f.run(`holidayRequest = async () => {
      const reply = new Uint8Array(20);
      reply[19] = 54;
      return reply;
    };`);
    await f.run('loadHolidayStatus({})');
    assert.equal(f.run('deviceUsesLiteTodoCalendarFont()'), compact);
    assert.equal(f.run('deviceSupportsLiteTodoFontUpload()'), false);
    f.run(`let todoStatus = 118; holidayRequest = async () => {
      const reply = new Uint8Array(20);
      reply[19] = todoStatus;
      return reply;
    };`);
    await f.run('loadHolidayStatus({})');
    assert.equal(f.run('deviceSupportsLiteTodoFontUpload()'), compact);
    assert.equal(f.run('deviceSupportsLiteTodoCounts()'), false);
    f.run('todoStatus |= 128');
    await f.run('loadHolidayStatus({})');
    assert.equal(f.run('deviceSupportsLiteTodoCounts()'), true);
    f.identity(identity);
    assert.equal(f.run('deviceSupportsLiteTimedTodo()'), false);
    assert.equal(f.run('deviceUsesLiteTodo16px()'), false);
    assert.equal(f.run('deviceUsesLiteTodoCalendarFont()'), false);
    assert.equal(f.run('deviceSupportsLiteTodoFontUpload()'), false);
    assert.equal(f.run('deviceSupportsLiteTodoCounts()'), false);
    assert.equal(f.run('devicePacketSupported([0x27,2,5,1,1])'), compact);
  }
});

test('Lite TODO preview and wire share WQY9 pixels and only rasterize missing characters', () => {
  const f = fixture();
  const fonts = require('../html/js/ui_tools/font_store_tool.js');
  const codec = require('../html/js/font_builder.js');
  Object.assign(f.context.window, { EPDFontStoreTool: fonts, EPDWebFonts: codec });
  const drawn = [];
  f.context.document.createElement = () => ({getContext: () => ({
    clearRect() {}, fillText(char) { drawn.push(char); },
    getImageData() { return {data: Uint8Array.of(0, 0, 0, 255)}; },
  })});
  const code = '月'.codePointAt(0);
  const shape = codec.glyph(fonts.bundledFont(0), code, 0);
  const preview = f.run('litePersonalGlyphs([0x6708]).get(0x6708)');
  for (let i = 0; i < 144; i++) {
    const x = i % 12 - shape.x, y = Math.floor(i / 12) - 10 + shape.y + shape.height;
    const ink = x >= 0 && x < shape.width && y >= 0 && y < shape.height && shape.pixels[y * shape.width + x];
    assert.equal((preview[i >> 3] >> (7 - (i & 7))) & 1, Number(ink));
  }
  const wire = f.run('litePersonalPack(5, new Uint8Array(16), ["月月新A"], 58)');
  assert.deepEqual(drawn, ['新']);
  assert.equal(wire.length, 58);
  const offset = code < '新'.codePointAt(0) ? 18 : 38;
  assert.equal(new DataView(wire.buffer).getUint16(offset, true), code);
  assert.deepEqual(wire.slice(offset + 2, offset + 20), preview);
});

test('an oversized Lite TODO payload is reported before a write begins', async () => {
  const f = fixture();
  f.identity([0x21, 1, 0x1b, 0x7f]);
  f.run('litePersonalState = async () => ({ max: 120 })');
  await assert.rejects(f.run('litePersonalSave(5, new Uint8Array(101), ["新任务"], {})'),
    { code: 'LITE_PERSONAL_CAPACITY' });
  assert.deepEqual(f.writes, []);
});

test('the Lite annotation capacity message identifies ASCII-only annotations', async () => {
  const f = fixture();
  f.identity([0x21, 1, 0x13, 0x7e]);
  f.run('litePersonalState = async () => ({ max: 260 })');
  await assert.rejects(f.run('litePersonalSave(4, new Uint8Array(272), ["A"], {})'),
    { code: 'LITE_PERSONAL_CAPACITY', message: /日期标注.*274 B.*260 B/ });
  assert.deepEqual(f.writes, []);
});

test('Lite 0x21 chooses the annotation bitmap format from record 4 capabilities', async () => {
  for (const native of [false, true]) {
    const f = fixture();
    f.identity([0x21, 1, 0x1b, 0x7f]);
    f.context.native = native;
    f.run(`const schemas = []; let builds = 0;
      holidayRequest = async (op, _, _token, _owner, _timeout, record, schema) => {
        if (record !== 4 || op !== 0) throw new Error('unexpected annotation write');
        schemas.push(schema);
        if (schema === 2 && !native) throw Object.assign(new Error('invalid schema'), {status: 1});
        const reply = new Uint8Array(schema === 2 ? 14 : 13);
        new DataView(reply.buffer).setUint16(5, 18, true);
        if (schema === 2) reply[13] = 1;
        return reply;
      };`);
    const operation = f.run('litePersonalSave(4, new Uint8Array(16), ["月"], null, null, async () => { ++builds; return new Uint8Array(34); })');
    await assert.rejects(operation, { code: 'LITE_PERSONAL_CAPACITY', requiredBytes: native ? 52 : 38 });
    assert.deepEqual(Array.from(f.run('schemas')), native ? [2] : [2, 1]);
    assert.equal(f.run('builds'), Number(native));
  }
});

test('Lite uploads the packed font atomically with TODO and reads both from the confirmed payload', async () => {
  const f = fixture();
  f.identity([0x21, 1, 0x1b, 0x7f]);
  const font = require('../html/js/lite_todo_font.js');
  f.context.window.EPDLiteTodoFont = font;
  const glyph = { x: 0, y: 0, width: 16, height: 16, advance: 17, pixels: new Uint8Array(256).fill(1) };
  const glyphs = new Map([46, 65, 0x6708].map(code => [code, glyph]));
  f.context.glyphs = glyphs;
  f.run(`bleDevice.id = 'lite-420-font'; liteTodo16px = liteTodoFontUpload = true;
    let max = 120, crc = 0, declared = 0, data = [], committed = false, ops = [];
    litePersonalState = async () => ({ max, length: committed ? data.length : 0, crc });
    holidayRequest = async (op, payload, token, owner, timeout, record) => {
      if (record !== 5) throw new Error('wrong record');
      ops.push(op);
      if (op === 2) {
        const fields = new DataView(payload.buffer);
        declared = fields.getUint16(4, true);
        crc = fields.getUint32(6, true);
      }
      if (op === 3) {
        const chunk = payload.slice(5);
        if ((payload[0] | payload[1] << 8) !== data.length || payload[2] !== chunk.length ||
          holidayCrc16(chunk) !== (payload[3] | payload[4] << 8)) throw new Error('invalid chunk');
        data.push(...chunk);
        return Uint8Array.of(0xad, 3, 5, token, 0, data.length & 255, data.length >> 8);
      }
      if (op === 4) {
        if (data.length !== declared || holidayCrc32(data) !== crc) throw new Error('wrong payload');
        committed = true;
        const reply = new Uint8Array(13);
        new DataView(reply.buffer).setUint32(9, crc, true);
        return reply;
      }
    };`);
  const save = 'litePersonalSave(5, new Uint8Array(101), ["月A"], {}, null, glyphs)';
  await assert.rejects(f.run(save), { code: 'LITE_PERSONAL_CAPACITY', requiredBytes: 243 });
  assert.equal(f.run('ops.length'), 0);
  f.run('max = 1548;');
  assert.equal(await f.run(save), true);
  const bytes = await f.run('litePersonalRead(5, {}, undefined, true)');
  assert.deepEqual(await f.run('litePersonalRead(5, {})'), new Uint8Array(101));
  assert.deepEqual(font.unpack(bytes.subarray(103)), glyphs);
  assert.equal(f.run('ops[0]'), 2);
  assert.equal(f.run('ops.at(-1)'), 4);
});

test('old one-byte identity keeps compatibility; explicit zero caps and unknown product are not full', () => {
  const f=fixture();
  f.identity([0x21]);
  assert.match(f.element('firmwareProfile').innerText,/类型未上报/);
  assert.equal(f.run('deviceSupports(5)'),true);
  f.identity([0x21,1,0,0]);
  assert.equal(f.run('deviceSupports(5)'),false);
  assert.equal(f.run('deviceModeSupported(1)'),false);
  f.identity([0x21,1,3,0x80]);
  assert.equal(f.element('firmwareProfile').innerText,'未知产品类型');
  assert.equal(f.run('deviceModeSupported(1)'),true);
});

test('incompatible/truncated identity fails while a compatible extended prefix is accepted', () => {
  for(const bytes of [[],[0x21,1],[0x21,1,3],[0x21,2,3,0x7e]]) {
    const f=fixture(); assert.throws(()=>f.identity(bytes),/不兼容/);
    assert.deepEqual(f.writes,[]);
  }
  const f=fixture(); f.identity([0x21,1,3,0x7e,99]);
  assert.equal(f.element('firmwareProfile').innerText,'Lite 精简版');
});

test('only product 3 with broadcast capability exposes demand mode and GPIO across reconnect', () => {
  const f=fixture();
  for(const [high,supported] of [[0x14,false],[0x7e,false],[0x84,false],[0xc4,true],[0xc0,false]]) {
    f.identity([0x21,1,3,high]);
    assert.equal(f.run('deviceOnDemandWakeSupported()'),supported);
    assert.equal(f.element('liteOnDemandOption').hidden,!supported);
    assert.equal(f.element('liteOnDemandOption').disabled,!supported);
    assert.equal(f.element('liteWakeupPin').hidden,!supported);
    assert.equal(f.element('liteWakeupPin').disabled,!supported);
    assert.equal(f.element('liteWakeupPinLabel').hidden,!supported);
    if(!supported) assert.equal(f.element('liteBroadcastMode').value,'0');
  }
  f.identity([0x21,1,3,0xc4]);
  assert.equal(f.element('firmwareProfile').innerText,'类型 3');
  assert.equal(f.element('liteBroadcastMode').disabled,false);
  assert.match(f.element('liteBroadcastHint').textContent,/按需模式/);
  f.identity([0x21,1,3,0x7e]);
  assert.doesNotMatch(f.element('liteBroadcastHint').textContent,/按需|GPIO/);
  f.identity([0x21]);assert.equal(f.run('deviceOnDemandWakeSupported()'),false);
});

test('raw packets cannot bypass the product restriction; constant broadcasting is retained', async () => {
  for(const high of [0x14,0x7e,0x84]) {
    const f=fixture();f.identity([0x21,1,3,high]);
    assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x27,1,2,1,9,1,0x40,6,1,0))'),false);
    assert.deepEqual(f.writes,[]);
    assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x27,1,2,1,9,0,0x40,6,1,0))'),true);
  }
  const f=fixture();f.identity([0x21,1,3,0xc4]);
  assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x27,1,2,1,9,1,0x40,6,1,0))'),true);
});

test('legacy Lite demand readback recovers to a constant setting without rewriting GPIO', async () => {
  const f=fixture();f.identity([0x21,1,3,0x7e]);
  f.run(`lastDeviceConfig=Uint8Array.from([20,19,6,5,4,3,2,7,16,18,255,1,0,0]);
    broadcastRequest=async()=>Uint8Array.from([0xad,0,2,1,0,1,0x40,6,1,0,1,0x40,6,1,0,0]);`);
  await f.run('loadBroadcastSettings()');
  assert.equal(f.element('liteBroadcastMode').value,'0');
  assert.equal(f.element('liteBroadcastInterval').value,'1000');
  assert.equal(f.element('liteWakeupPin').value,'');
  assert.match(f.element('liteBroadcastState').textContent,/不支持按需唤醒/);
  assert.deepEqual(f.writes,[]);
});

test('save rejects injected demand mode before any config read or write', async () => {
  const f=fixture();f.identity([0x21,1,3,0x7e]);
  f.element('liteBroadcastMode').value='1';
  f.run(`runDeviceOperation=async(kind,action)=>action({});
    readMigrationConfig=async()=>{throw new Error('unexpected GPIO read');};`);
  await assert.rejects(f.run('saveBroadcastSettings()'),/仅支持产品类型 3/);
  assert.deepEqual(f.writes,[]);
});

test('Lite interval-only save commits constant mode and never touches the recovery config', async () => {
  const f=fixture();f.identity([0x21,1,3,0x7e]);
  f.element('liteBroadcastInterval').value='1250';
  f.run(`const broadcastCalls=[];
    broadcastRequest=async(op,payload)=>{
      broadcastCalls.push([op,payload]);
      return op ? new Uint8Array(14) : Uint8Array.from([0xad,0,2,1,0,0,0xd0,7,1,0,0,0xd0,7,1,0,0]);
    };
    readMigrationConfig=async()=>{throw new Error('unexpected GPIO read');};`);
  assert.equal(await f.run('saveBroadcastSettings()'),true);
  assert.deepEqual(JSON.parse(f.run('JSON.stringify(broadcastCalls)')),[[1,[0,0xd0,7,1,0]],[0,[]]]);
  assert.deepEqual(f.writes,[]);
});

test('Full and Lite negotiate idle settings and can save a custom duration or stay connected', async () => {
  for (const identity of [[0x21, 1, 3, 0x7e], [0x21, 1, 0x1b, 0x7f], [0x21, 1, 0xff, 0x34]]) {
    const f = fixture();
    f.identity(identity);
    const full = identity[3] === 0x34;
    const packet = '[0x27,0,7,1,1]';
    assert.equal(f.element('liteIdleSettings').hidden, !full);
    assert.equal(f.run(`devicePacketSupported(${packet})`), full);
    if (full) {
      assert.equal(f.element('liteBroadcastSettings').hidden, false);
      assert.equal(f.element('liteOnDemandOption').hidden, true);
    } else {
      assert.match(f.run('liteIdleDescription()'), /120 秒/);
    }
    f.run(`holidayRequest = async () => {
        const reply = new Uint8Array(20); reply[19] = 8; return reply;
      };
      let savedTimeout = 420, rejectSave = false;
      epdCharacteristic.writeValueWithResponse = async request => {
        capture(request);
        if (request[1] === 1 && !rejectSave) savedTimeout = request[5] | request[6] << 8;
        const result = rejectSave ? [0xad, request[1], request[2], request[4], 3]
          : [0xad, request[1], request[2], request[4], 0, savedTimeout & 255, savedTimeout >> 8];
        handleNotify(new DataView(Uint8Array.from(result).buffer));
      };`);
    if (!full) await f.run('loadHolidayStatus({})');
    await f.run(`runDeviceOperation('read', async owner => applyLiteIdleTimeout(await requestLiteIdleTimeout(0, [], owner)))`);
    assert.equal(f.run(`devicePacketSupported(${packet})`), true);
    assert.equal(f.element('liteIdleSettings').hidden, false);
    assert.equal(f.element('liteIdleMode').value, 'custom');
    assert.equal(f.element('liteIdleSeconds').value, '420');

    f.element('liteIdleSeconds').value = '0';
    assert.equal(await f.run('saveLiteIdleTimeout()'), false);
    assert.match(f.element('liteIdleState').textContent, /整数时长/);
    assert.equal(f.writes.length, 1);
    f.element('liteIdleSeconds').value = '901';
    assert.equal(await f.run('saveLiteIdleTimeout()'), true);
    assert.deepEqual(f.writes.at(-1), [0x27, 1, 7, 1, 2, 0x85, 3]);
    assert.match(f.element('status').innerHTML, /901 秒/);

    f.element('liteIdleMode').value = '0';
    f.run('updateLiteIdleControls(); rejectSave = true;');
    assert.equal(f.element('liteIdleCustomField').hidden, true);
    assert.equal(await f.run('saveLiteIdleTimeout()'), false);
    assert.equal(f.run('liteIdleTimeout'), 901);
    f.run('rejectSave = false');
    assert.equal(await f.run('saveLiteIdleTimeout()'), true);
    assert.deepEqual(f.writes.at(-1).slice(5), [0, 0]);
    assert.match(f.element('status').innerHTML, /一直连接/);

    f.run('disconnect()');
    assert.equal(f.element('liteIdleSettings').hidden, true);
    assert.equal(f.run(`devicePacketSupported(${packet})`), false);
  }
});

test('lite rejects unsupported direct mode, config, time, resource and raw writes before GATT', async () => {
  const f=fixture(); f.identity([0x21,1,3,0x7e]);
  for(const mode of [2,3,4,5]) {
    assert.equal(await f.run(`sendTimeCommand(${mode},'test')`),false);
    assert.equal(await f.run(`writeRawPacket(Uint8Array.of(0x22,${mode},1))`),false);
    assert.equal(await f.run(`writeRawPacket(Uint8Array.of(0x20,0,0,0,0,8,${mode}))`),false);
    assert.equal(await f.run(`writeRawPacket(Uint8Array.from([0x90,...Array(11).fill(0),${mode},0,0]))`),false);
  }
  for(const packet of [[0x24,2],[0x26,0],[0x27,0,9,1,1]]) {
    f.context.packet=Uint8Array.from(packet);
    assert.equal(await f.run('writeRawPacket(packet)'),false);
  }
  assert.deepEqual(f.writes,[]);
  for(const packet of [[0x23,0,0,0,0,8],[0x30,0,0,1],[0x27,0,2,1,1],[0x27,0,3,1,1]]) {
    f.context.packet=Uint8Array.from(packet);
    assert.equal(await f.run('writeRawPacket(packet)'),true);
  }
  assert.equal(f.writes.length,4);
  f.identity([0x21,1,0xff,0x10]);
  assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x22,3,1))'),true);
  assert.equal(await f.run('writeRawPacket(Uint8Array.of(0x26,0))'),true);
});

test('late UC8179 config notification cannot re-enable lite full-screen clock', () => {
  const f=fixture(); f.identity([0x21,1,3,0x7e]);
  const driver=f.element('epddriver');
  const option={value:'07',textContent:'UC8179',getAttribute:()=>null};
  driver.options=[option]; driver.querySelector=()=>option;
  f.run('updateDitcherOptions=()=>{};');
  f.context.packet=new DataView(Uint8Array.from([1,2,3,4,5,6,7,7,0,0,0,1,0,0]).buffer);
  f.run('handleNotify(packet)');
  assert.equal(f.element('legacyclockbutton').style.display,'none');
  assert.equal(f.element('legacyclockbutton').disabled,true);
});

function navigationFixture() {
  const nodes=new Map(), events=new Map();
  let activeElement=null;
  const node=(id,attributes={})=>{
    const listeners=new Map();
    const n={id,hidden:false,style:{},value:'draft stays',attributes,
      classList:{add(){},remove(){}},
      getAttribute:key=>attributes[key],setAttribute:(key,value)=>{attributes[key]=value;},
      removeAttribute:key=>{delete attributes[key];},
      addEventListener:(key,callback)=>{listeners.set(key,callback);},
      focus:()=>{activeElement=n;}, contains:child=>child===n,
      querySelector:()=>null, closest:()=>n, insertBefore(){},
      dispatch:(key,event={})=>listeners.get(key)?.({preventDefault(){},...event}),
    };
    nodes.set(id,n); return n;
  };
  const ids=['deviceConnection','imageWorkspace','todoWorkspace','calendarWorkspace','externalResources'];
  const panels=ids.map(id=>node(id));
  const links=ids.map(id=>node('link-'+id,{href:'#'+id}));
  const shortcut=node('shortcut',{'data-workspace-link':'todoWorkspace'});
  node('workspaceNav').querySelectorAll=()=>links;
  node('workspaceViewport');
  const location={hash:'#todoWorkspace'};
  const sandbox={console,setTimeout,clearTimeout,URL,location,navigator:{},
    history:{replaceState(_s,_t,hash){location.hash=hash;},pushState(_s,_t,hash){location.hash=hash;}},
    document:{readyState:'loading',getElementById:id=>nodes.get(id)||null,
      createElement:()=>node('loading-hint'),
      querySelector:()=>null,querySelectorAll:selector=>selector==='[data-workspace-link]'?[shortcut]:[],
      addEventListener(){},get activeElement(){return activeElement;}},
    addEventListener:(key,callback)=>events.set(key,callback),
    deviceWorkspaceAvailable:id=>!sandbox.lite || !ids.slice(2).includes(id),
  };
  sandbox.window=sandbox;
  const context=vm.createContext(sandbox);
  vm.runInContext(read('console_ui.js'),context);
  context.ConsoleUI.init();
  return {context,panels,links,shortcut,location,events};
}

test('navigation hides unsupported workspaces without unmounting drafts; hashes and keyboard obey capabilities', () => {
  const f=navigationFixture();
  assert.equal(f.panels[2].hidden,false);
  f.context.lite=true;
  f.context.ConsoleUI.updateConnection({connected:true});
  assert.deepEqual(f.links.map(link=>link.hidden),[false,false,true,true,true]);
  assert.equal(f.shortcut.hidden,true);
  assert.equal(f.panels[0].hidden,false);
  assert.equal(f.location.hash,'#deviceConnection');
  assert.equal(f.panels[2].value,'draft stays');
  f.links[0].dispatch('keydown',{key:'End'});
  assert.equal(f.context.document.activeElement,f.links[1]);
  f.location.hash='#externalResources/advanced'; f.events.get('hashchange')();
  assert.equal(f.location.hash,'#deviceConnection');
  assert.equal(f.panels[4].hidden,true);
  f.context.lite=false; f.context.ConsoleUI.updateConnection({connected:false});
  assert(f.links.every(link=>!link.hidden)); assert.equal(f.shortcut.hidden,false);
  f.links[2].dispatch('click');
  assert.equal(f.panels[2].hidden,false); assert.equal(f.panels[2].value,'draft stays');
});

test('discovery editor previews overnight windows, validates drafts and hides inactive controls', () => {
  const f = fixture();
  f.identity([0x21,1,3,0x7e,255,15]);
  f.element('broadcastStart').value = '23:30';
  f.element('broadcastEnd').value = '01:00';
  f.run("savedBroadcastInterval = 1600; editBroadcast({dataset:{mode:'3'}})");
  assert.equal(f.element('broadcastModes').hidden, false);
  assert.equal(f.element('broadcastNextDay').hidden, false);
  assert.equal(f.element('broadcastDuration').textContent, '每天广播 1 小时 30 分钟');
  assert.equal(f.element('broadcastSpan').style.right, '0');
  assert.equal(f.element('broadcastWrap').style.width, 60 / 1440 * 100 + '%');
  f.element('broadcastStart').value = '01:00';
  f.run('editBroadcast()');
  assert.equal(f.element('broadcastPreview').hidden, true);
  assert.match(f.element('broadcastError').textContent, /不能相同/);
  assert.equal(f.element('saveBroadcastButton').disabled, true);
  f.element('broadcastStart').value = '00:45';
  f.element('liteBroadcastInterval').value = '19';
  f.run('editBroadcast()');
  assert.equal(f.element('broadcastNextDay').hidden, true);
  assert.equal(f.element('broadcastDuration').textContent, '每天广播 15 分钟');
  assert.match(f.element('broadcastError').textContent, /间隔/);
  f.run("editBroadcast({dataset:{ms:'250'}})");
  assert.equal(f.element('liteBroadcastInterval').value, '250');
  assert.equal(f.element('saveBroadcastButton').disabled, false);
  f.run("editBroadcast({dataset:{mode:'2'}})");
  assert.equal(f.element('broadcastIntervalField').hidden, true);
  assert.equal(f.element('broadcastTimes').hidden, true);
  assert.match(f.element('broadcastRecovery').textContent, /120 秒/);
  f.run("editBroadcast({dataset:{mode:'0'}})");
  assert.equal(f.element('broadcastIntervalField').hidden, false);
  assert.equal(f.element('liteBroadcastInterval').value, '250');
});

test('Full and Lite save and restore nightly discovery and complete shutdown', async () => {
  for (const high of [0x14, 0x7e]) {
    const f = fixture();
    f.identity([0x21,1,3,high,255,15]);
    f.run(`runDeviceOperation=async(kind,action)=>action({});
      let savedAdv;
      broadcastRequest=async(op,payload)=>{
        if(op){savedAdv=payload;return new Uint8Array(14);}
        return Uint8Array.from([0xad,0,2,1,0,...savedAdv,0,0x40,6,1,0,1]);
      };`);
    f.element('liteBroadcastMode').value='3';
    f.element('liteBroadcastInterval').value='1000';
    f.element('broadcastStart').value='23:00';
    f.element('broadcastEnd').value='23:00';
    await assert.rejects(f.run('saveBroadcastSettings()'),/不能相同/);
    f.element('broadcastEnd').value='01:00';
    await f.run('saveBroadcastSettings()');
    assert.deepEqual(JSON.parse(f.run('JSON.stringify(savedAdv)')),[0xab,64,6,60,32]);
    assert.equal(f.element('broadcastStart').value,'23:00');
    assert.equal(f.element('broadcastEnd').value,'01:00');
    f.element('liteBroadcastInterval').value='';
    f.element('liteBroadcastMode').value='2';
    f.run('updateBroadcastFields()');
    assert.equal(f.element('liteBroadcastInterval').disabled,true);
    assert.equal(f.element('liteBroadcastInterval').value,'1000');
    f.element('liteBroadcastInterval').value='invalid';
    await f.run('saveBroadcastSettings()');
    assert.deepEqual(JSON.parse(f.run('JSON.stringify(savedAdv)')),[2,64,6,1,0]);
    assert.equal(f.element('liteBroadcastMode').value,'2');
    assert.equal(f.element('broadcastRecovery').hidden,false);
    f.identity([0x21,1,3,high,255,7]);
    assert.equal(f.element('broadcastDaily').hidden,true);
    assert.equal(f.element('liteBroadcastMode').value,'0');
  }
});

test('broadcast save rejects a stale mode, interval or schedule even with a successful ACK', async () => {
  for (const index of [0, 1, 2, 3, 4]) {
    const f = fixture();
    f.identity([0x21,1,3,0x7e,255,15]);
    f.run(`const notices = [];
      showToast = message => notices.push(message);
      let sent;
      broadcastRequest = async (op, payload) => {
        if (op) { sent = payload; return new Uint8Array(14); }
        const saved = sent.slice();
        saved[${index}] ^= ${index === 0 ? 2 : 1};
        return Uint8Array.from([0xad,0,2,1,0,...saved,...sent,1]);
      };
      savedBroadcastInterval = 1600;`);
    f.element('liteBroadcastMode').value = index === 0 ? '2' : '3';
    f.element('liteBroadcastInterval').value = '1000';
    f.element('broadcastStart').value = '23:00';
    f.element('broadcastEnd').value = '01:00';
    assert.equal(await f.run('saveBroadcastSettings()'), false);
    assert.match(f.element('liteBroadcastState').textContent, /回读不一致/);
    assert.equal(f.run('notices.length'), 1);
    assert.match(f.run('notices[0]'), /回读不一致/);
    if (index === 0) assert.equal(f.element('liteBroadcastMode').value, '0');
  }
});

test('broadcast controls stay locked through SET and GET and recover from timeouts', async () => {
  for (const failure of ['set', 'get', 'length', 'none']) {
    const f = fixture();
    f.identity([0x21,1,3,0x7e,255,15]);
    f.run(`const notices = []; showToast = text => notices.push(text);
      let finishSet, finishGet;
      broadcastRequest = op => new Promise((resolve, reject) => {
        if (op) finishSet = value => value ? resolve(value) : reject(new Error('提交超时'));
        else finishGet = value => value ? resolve(value) : reject(new Error('回读超时'));
      });`);
    const state = f.element('liteBroadcastState');
    state.textContent = '已保存关闭广播，断开连接后无法搜索。';
    f.element('liteBroadcastMode').value = '3';
    f.element('liteBroadcastInterval').value = '1000';
    f.element('broadcastStart').value = '23:00';
    f.element('broadcastEnd').value = '01:00';
    const checkLocked = locked => {
      for (const id of ['liteBroadcastMode', 'liteBroadcastInterval', 'broadcastStart', 'broadcastEnd', 'saveBroadcastButton'])
        assert.equal(f.element(id).disabled, locked, id);
    };
    const save = f.run('saveBroadcastSettings()');
    checkLocked(true);
    assert.match(state.textContent, /正在保存/);
    if (failure === 'set') f.run('finishSet(null)');
    else {
      f.run('finishSet(new Uint8Array(14))');
      await new Promise(resolve => setImmediate(resolve));
      checkLocked(true);
      assert.match(state.textContent, /正在核对/);
      if (failure === 'get') f.run('finishGet(null)');
      else if (failure === 'length') f.run('finishGet(new Uint8Array(5))');
      else f.run('finishGet(Uint8Array.from([0xad,0,2,1,0,0xab,64,6,60,32,2,64,6,1,0,1]))');
    }
    assert.equal(await save, failure === 'none');
    checkLocked(false);
    assert.match(state.textContent, failure === 'none' ? /已保存每日时段/ : /未能确认/);
    assert.match(f.run('notices[0]'), failure === 'none' ? /已保存/ : /未确认/);
  }
});

test('late broadcast readback cannot overwrite a new connection', async () => {
  const f = fixture();
  f.identity([0x21,1,3,0x14,255,15]);
  f.run(`const notices = []; showToast = text => notices.push(text);
    let finishGet;
    broadcastRequest = async op => op ? new Uint8Array(14) : new Promise(resolve => { finishGet = resolve; });`);
  f.element('liteBroadcastMode').value = '0';
  f.element('liteBroadcastInterval').value = '1000';
  const save = f.run('saveBroadcastSettings()');
  await new Promise(resolve => setImmediate(resolve));
  f.run('disconnect()');
  assert.equal(f.element('liteBroadcastState').textContent, '');
  f.run('gattServer = {connected:true}; epdCharacteristic = {};');
  f.identity([0x21,1,3,0x7e,255,15]);
  f.run(`const oldRequest = finishGet;
    broadcastRequest = async () => Uint8Array.from([0xad,0,2,1,0,2,64,6,1,0,2,64,6,1,0,0]);`);
  await f.run('loadBroadcastSettings()');
  f.run('oldRequest(Uint8Array.from([0xad,0,2,1,0,0,64,6,1,0,0,64,6,1,0,0]))');
  assert.equal(await save, false);
  assert.match(f.element('liteBroadcastState').textContent, /已保存关闭广播/);
  assert.equal(f.element('liteBroadcastMode').disabled, false);
  assert.equal(f.element('liteBroadcastInterval').disabled, true);
  assert.equal(f.run('notices.length'), 0);
});

test('Lite TODO estimates match the encoded payload with duplicate glyphs', () => {
  const f = fixture();
  const size = f.run('liteTodoEstimate(new Uint8Array(16), ["月月新A","新"])');
  assert.equal(size.bytes,58);
  assert.equal(size.count,2);
  assert.equal(size.max,1548);
});
