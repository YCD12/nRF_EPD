'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');
const firmwarePolicy = require('../html/js/main.js');

function load(extra = {}) {
  const context = {TextEncoder, TextDecoder, Uint8Array, DataView, ArrayBuffer, setTimeout, clearTimeout,
    appVersion: firmwarePolicy.newWebMinVersion, EpdFirmwarePolicy: firmwarePolicy, ...extra};
  context.window = context;
  vm.runInNewContext(fs.readFileSync('html/js/calendar_annotations.js', 'utf8'), context);
  return context.CalendarAnnotations;
}

function ack(status, crc) {
  const packet = new Uint8Array(12);
  packet[0] = 0xA8;
  packet[1] = 3;
  packet[2] = status;
  new DataView(packet.buffer).setUint32(8, crc, true);
  return packet;
}

test('lite capability rejects annotation device actions before any write', () => {
  let writes=0;
  const annotations=load({deviceSupports:bit=>bit!==4, write:()=>{++writes;}, epdCharacteristic:{}});
  assert.equal(annotations.requireDevice(),false);
  assert.equal(writes,0);
});

test('durable annotation save accepts only matching business CRC', async () => {
  const annotations = load();
  const bytes = annotations.pack();
  const expected = annotations.crc32(bytes);
  const completion = annotations.waitForCommit(bytes);
  assert.equal(annotations.handleNotification(ack(0, expected ^ 1)), true);
  assert.ok(annotations._commitWaiter);
  assert.equal(annotations.handleNotification(ack(0, expected)), true);
  assert.equal(await completion, true);
});

test('device failure does not become a successful save confirmation', async () => {
  const annotations = load();
  const bytes = annotations.pack();
  const completion = annotations.waitForCommit(bytes);
  annotations.handleNotification(ack(5, annotations.crc32(bytes)));
  assert.equal(await completion, false);
});

test('new labels accept missing BMP glyphs and reject unsupported encodings', () => {
  const annotations = load();
  assert.equal(annotations.assertLabel('生日会'), '生日会');
  assert.equal(annotations.assertLabel('休', annotations.POS_CORNER), '休');
  assert.throws(() => annotations.assertLabel('生日', annotations.POS_CORNER), /最多显示 1 个字/);
  for (const text of ['😀', '\ud800', 'a\u0000b', '1234567890']) assert.throws(() => annotations.assertLabel(text));
});

test('legacy corner text can be backed up but must be shortened before saving to Full or Lite', async () => {
  for (const lite of [false, true]) {
    let writes = 0;
    const logs = [];
    const annotations = load({
      deviceUsesLitePersonal: () => lite,
      epdCharacteristic: {},
      write: async () => { ++writes; },
      litePersonalSave: async () => { ++writes; },
      addLog: message => logs.push(message),
    });
    const legacy = [{ date: '2026-10-01', label: '国庆节', position: annotations.POS_CORNER }];
    const backup = annotations.pack(legacy, { preserveLegacyCorners: true });
    annotations.annotations = annotations.unpack(backup);

    await annotations.saveOperation(null);

    assert.equal(writes, 0);
    assert.match(logs.at(-1), /2026-10-01.*右上角最多显示 1 个字/);
    assert.equal(annotations.annotations[0].label, '国庆节');
    assert.deepEqual(annotations.pack(annotations.annotations, { preserveLegacyCorners: true }), backup);
  }
});

test('the Lite save sends Full-font bitmaps only to firmware that supports native annotation glyphs', async () => {
  for (const nativeAnnotationFont of [false, true]) {
    const bitmaps = new Uint8Array(34);
    let uploaded, generated = 0;
    const annotations = load({
      epdCharacteristic: {}, write: async () => assert.fail('expected the Lite transport'),
      deviceUsesLitePersonal: () => true,
      EPDFontStoreTool: { loadDefault: async () => [] },
      EPDWebFonts: { calendarAnnotationBitmaps: async (_fonts, labels) => {
        assert.equal(labels.join(''), '月');
        ++generated;
        return bitmaps;
      } },
      litePersonalSave: async (record, _bytes, _labels, _owner, _previous, prepareGlyphs) => {
        assert.equal(record, 4);
        assert.equal(typeof prepareGlyphs, 'function');
        if (nativeAnnotationFont) uploaded = await prepareGlyphs();
      },
    });
    annotations.annotations = [{ date: '2026-10-01', label: '月', position: annotations.POS_CORNER }];
    assert.equal(await annotations.saveOperation(null), true);
    assert.equal(generated, nativeAnnotationFont ? 1 : 0);
    assert.equal(uploaded, nativeAnnotationFont ? bitmaps : undefined);
  }
});

test('font requests include the smaller glyphs for a large corner label', () => {
  const annotations = load();
  annotations.annotations = [
    { label: '生日', fontSize: 0 }, { label: '聚', fontSize: 12 },
    { label: 'A会', fontSize: 12 }, { label: '约', fontSize: 9 }, { label: '' },
    { label: '程', fontSize: 12, position: annotations.POS_CORNER }
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(annotations.fontRequests())), [
    { slot: 0, text: '生日A会约程' }, { slot: 1, text: '生日聚程' }
  ]);
});

test('font load completes under the annotation owner before any annotation write or commit timer', async () => {
  const calls = [], owner = {};
  let annotations;
  annotations = load({ appVersion: 0x39, epdCharacteristic: {}, EpdCmd: { SET_ANNOTATIONS: 0x24 }, addLog() {},
    document: { getElementById: () => null }, DeviceOperations: { current: owner, assert: value => assert.equal(value, owner) },
    ExternalResourceInstaller: { ensureFonts: async (requests, value) => {
      assert.equal(value, owner); assert.equal(annotations._commitWaiter, null);
      calls.push('font-loaded'); return { changed: true, added: [{ slot: 0, codePoint: 0x751f }] };
    } },
    write: async () => { calls.push('annotation'); annotations.handleNotification(ack(0, annotations.crc32(annotations.pack()))); return true; }
  });
  annotations.annotations = [{ date: '2026-10-05', label: '生', fontSize: 9 }];
  await annotations.saveOperation(owner);
  assert.equal(calls[0], 'font-loaded');
  assert.ok(calls.slice(1).every(call => call === 'annotation'));
  assert.equal(annotations._commitWaiter, null);
});

test('font failure prevents annotation writes and reports a retryable failure', async () => {
  const messages = [], calls = [];
  const annotations = load({ appVersion: 0x39, epdCharacteristic: {}, EpdCmd: { SET_ANNOTATIONS: 0x24 },
    document: { getElementById: () => null }, addLog: message => messages.push(message),
    ExternalResourceInstaller: { ensureFonts: async () => { throw new Error('字体加载失败'); } },
    write: async () => { calls.push('annotation'); return true; }
  });
  annotations.annotations = [{ date: '2026-10-05', label: '生' }];
  await annotations.saveOperation(null);
  assert.deepEqual(calls, []);
  assert.equal(annotations._commitWaiter, null);
  assert.match(messages.at(-1), /字体加载失败/);
});

function saveFixture(version, options = {}) {
  if (arguments.length === 0) version = firmwarePolicy.newWebMinVersion;
  const messages = [], packets = [], fontCalls = [];
  let stored, annotations;
  const extra = {
    appVersion: version, epdCharacteristic: {}, EpdCmd: { SET_ANNOTATIONS: 0x24 },
    document: { getElementById: id => id === 'mtusize' ? { value: 20 } : null },
    addLog: message => messages.push(message),
    ExternalResourceInstaller: { ensureFonts: async requests => {
      fontCalls.push(requests);
      if (options.fontFailure) throw new Error('设备资源连接不可用或正在执行其他任务');
      return { changed: false, added: [] };
    } },
    write: async (command, payload) => {
      assert.equal(command, 0x24);
      packets.push(Array.from(payload));
      assert.ok(payload.length + 1 <= 20, 'annotation writes must fit the effective MTU');
      if (payload[0] === 0) {
        const offset = payload[1] | (payload[2] << 8);
        const length = payload[3] | (payload[4] << 8);
        if (!stored) stored = new Uint8Array(length);
        stored.set(payload.subarray(5), offset);
        if (options.autoCommit !== false && offset + payload.length - 5 === length)
          annotations.handleNotification(ack(0, annotations.crc32(stored)));
      } else if (payload[0] === 1) {
        stored = new Uint8Array(annotations.HEADER_SIZE);
        new DataView(stored.buffer).setUint32(0, annotations.MAGIC, true);
        stored[4] = annotations.VERSION;
        stored[5] = annotations.RECORD_SIZE;
        if (options.autoCommit !== false)
          annotations.handleNotification(ack(0, annotations.crc32(stored)));
      } else if (payload[0] === 2) {
        if (!stored) stored = annotations.pack();
        for (let offset = 0; offset < stored.length; offset += 15) {
          annotations.handleNotification(Uint8Array.of(0xA2, offset & 255, offset >> 8,
            stored.length & 255, stored.length >> 8, ...stored.subarray(offset, offset + 15)));
        }
      } else assert.fail('unexpected annotation operation');
      return true;
    },
  };
  if (Object.hasOwn(options, 'policy')) extra.EpdFirmwarePolicy = options.policy;
  annotations = load(extra);
  annotations.persist = annotations.render = () => {};
  annotations.annotations = [{ date: '2026-10-26', label: '生', fontSize: 9, position: 1 }];
  return { annotations, messages, packets, fontCalls, saved: () => stored };
}

for (const version of [firmwarePolicy.newWebMinVersion, 0x28, 0x33, 0x34]) {
  test(`firmware 0x${version.toString(16)} supports fonts, corner labels, durable saves and readback under the shared policy`, async () => {
    const f = saveFixture(version);
    const expected = f.annotations.pack();
    await f.annotations.saveOperation(null);
    assert.equal(f.fontCalls.length, 1);
    assert.deepEqual(f.saved(), expected);
    assert.ok(f.packets.some(payload => payload[0] === 0));
    assert.equal(f.packets.filter(payload => payload[0] === 2).length, 0);
    assert.equal(f.annotations._commitWaiter, null);
    assert.ok(f.messages.some(message => /已保存 1 条日期标注到外置 Flash/.test(message)));
    assert.equal(await f.annotations.loadFromDevice(), true);
    assert.equal(f.packets.filter(payload => payload[0] === 2).length, 1);
    assert.equal(f.annotations.annotations[0].label, '生');
    assert.equal(f.annotations.annotations[0].position, 1);
  });
}

test('firmware at the new-web boundary waits for durable confirmation and rejects failed commits', async () => {
  const f = saveFixture(firmwarePolicy.newWebMinVersion, { autoCommit: false });
  let completed = false;
  const work = f.annotations.saveOperation(null).then(() => { completed = true; });
  await new Promise(setImmediate);
  assert.equal(completed, false);
  assert.ok(f.annotations._commitWaiter);
  assert.ok(!f.messages.some(message => /已保存/.test(message)));
  f.annotations.handleNotification(ack(5, f.annotations.crc32(f.saved())));
  await work;
  assert.match(f.messages.at(-1), /设备未确认标注已写入外置 Flash/);
  assert.equal(f.fontCalls.length, 1);
});

for (const version of [firmwarePolicy.newWebMinVersion, 0x28, 0x39]) {
  test(`firmware ${version} never silently skips a failed modern font check`, async () => {
    const f = saveFixture(version, { fontFailure: true });
    await f.annotations.saveOperation(null);
    assert.equal(f.fontCalls.length, 1);
    assert.deepEqual(f.packets, []);
    assert.match(f.messages.at(-1), /设备资源连接不可用/);
    assert.ok(!f.messages.some(message => /设备已有字库/.test(message)));
    assert.equal(f.annotations._commitWaiter, null);
  });
}

test('without the shared firmware policy no annotation device operation proceeds', async () => {
  const f = saveFixture(firmwarePolicy.newWebMinVersion, { policy: undefined });
  await f.annotations.saveOperation(null);
  assert.equal(f.fontCalls.length, 0);
  assert.deepEqual(f.packets, []);
  assert.match(f.messages.at(-1), /固件不支持新版网页|版本尚未确认/);
});

test('dot-only annotations skip fonts but still require durable save confirmation', async () => {
  const f = saveFixture();
  f.annotations.annotations[0].label = '';
  await f.annotations.saveOperation(null);
  assert.deepEqual(f.fontCalls, []);
  assert.ok(f.packets.some(payload => payload[0] === 0));
  assert.ok(!f.messages.some(message => /设备已有字库/.test(message)));
});

for (const version of [firmwarePolicy.newWebMinVersion - 1, undefined, null, NaN, firmwarePolicy.newWebMinVersion + 0.5]) {
  test(`unconfirmed or below-boundary firmware ${version} cannot read, save or clear annotations`, async () => {
    const rejected = saveFixture(version);
    await rejected.annotations.saveOperation(null);
    await rejected.annotations.clearOperation(null);
    assert.equal(await rejected.annotations.loadFromDevice(), false);
    assert.deepEqual(rejected.fontCalls, []);
    assert.deepEqual(rejected.packets, []);
    assert.match(rejected.messages.at(-1), /固件不支持新版网页|版本尚未确认/);
  });
}

test('firmware at the shared boundary can clear annotations only after its durable ACK', async () => {
  const f = saveFixture(firmwarePolicy.newWebMinVersion, { autoCommit: false });
  let finished = false;
  const work = f.annotations.clearOperation(null).then(() => { finished = true; });
  await new Promise(setImmediate);
  assert.equal(finished, false);
  assert.equal(f.annotations.annotations.length, 1);
  f.annotations.handleNotification(ack(0, f.annotations.crc32(f.saved())));
  await work;
  assert.equal(f.annotations.annotations.length, 0);
  assert.match(f.messages.at(-1), /已清除设备标注并写入外置 Flash/);
});

test('late cancelled annotation request cannot settle or cancel a replacement read', async () => {
  let completeOldWrite, writes = 0;
  const annotations = load({ addLog() {}, epdCharacteristic: {}, EpdCmd: {SET_ANNOTATIONS: 0x24},
    write: () => ++writes === 1 ? new Promise(resolve => { completeOldWrite = resolve; }) : Promise.resolve(true) });
  annotations.persist = annotations.render = () => {};
  const old = annotations.readDeviceAnnotations(null);
  annotations.cancelLoad();
  const current = annotations.readDeviceAnnotations(null), currentTimer = annotations._loadTimer;
  completeOldWrite(false);
  assert.equal(await old, false);
  assert.equal(annotations._loadTimer, currentTimer);
  assert.equal(typeof annotations._resolveLoad, 'function');
  const payload = annotations.pack();
  annotations.handleNotification(Uint8Array.of(0xa2, 0, 0, payload.length, 0, ...payload));
  assert.equal((await current).length, 0);
  assert.equal(annotations._resolveLoad, null);
  assert.equal(annotations._loadTimer, null);
  annotations.annotations = [{ date: '2026-10-01', label: 'local' }];
  annotations.handleNotification(Uint8Array.of(0xa2, 0, 0, payload.length, 0, ...payload));
  assert.equal(annotations.annotations[0].label, 'local');
});

test('automatic Lite read preserves a local draft, including an intentional empty list', async () => {
  let stored = '[{"date":"2026-11-25","label":"本地"}]', reads = 0;
  const annotations = load({ epdCharacteristic: {}, write() {}, deviceUsesLitePersonal: () => true,
    localStorage: { getItem: () => stored, setItem: (key, value) => { stored = value; } },
    litePersonalRead: async () => { ++reads; return null; } });
  annotations.render = () => {};
  annotations.loadLocal();
  await annotations.loadFromDevice(null, { automatic: true });
  assert.equal(annotations.annotations[0].label, '本地');
  assert.match(stored, /本地/);
  stored = '[]'; annotations.loadLocal();
  await annotations.loadFromDevice(null, { automatic: true });
  assert.equal(reads, 0);
});

test('manual Lite read confirms replacement and protects changes made during readback', async () => {
  let approve = false, completeRead;
  const annotations = load({ epdCharacteristic: {}, write() {}, deviceUsesLitePersonal: () => true,
    confirm: () => approve, litePersonalRead: () => new Promise(resolve => { completeRead = resolve; }) });
  annotations.render = () => {};
  annotations.annotations = [{ date: '2026-11-24', label: '草稿' }];
  assert.equal(await annotations.loadFromDevice(), false);
  assert.equal(completeRead, undefined);
  approve = true;
  const reading = annotations.loadFromDevice();
  annotations.annotations[0].label = '期间修改';
  completeRead(null);
  assert.equal(await reading, false);
  assert.equal(annotations.annotations[0].label, '期间修改');
  const confirmed = annotations.loadFromDevice();
  completeRead(null);
  assert.equal(await confirmed, true);
  assert.equal(annotations.annotations.length, 0);
});

function editorFixture(saved = [], today = null) {
  class Element {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.value = '';
      this.hidden = false;
      this._text = '';
      this._attributes = new Map();
      this._classes = new Set();
      this.listeners = new Map();
      this.classList = {
        toggle: (name, enabled) => enabled ? this._classes.add(name) : this._classes.delete(name),
        contains: name => this._classes.has(name),
      };
    }
    set className(value) { this._classes = new Set(value.split(/\s+/).filter(Boolean)); }
    get className() { return [...this._classes].join(' '); }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    set innerHTML(value) {
      assert.equal(value, '', 'list rendering must not interpolate HTML');
      this._text = '';
      this.children = [];
    }
    appendChild(child) { this.children.push(child); return child; }
    setAttribute(name, value) { this._attributes.set(name, String(value)); }
    getAttribute(name) { return this._attributes.get(name) ?? null; }
    addEventListener(name, handler) {
      const handlers = this.listeners.get(name) || [];
      handlers.push(handler);
      this.listeners.set(name, handlers);
    }
    dispatch(name, extra = {}) {
      for (const handler of this.listeners.get(name) || []) handler({ type: name, ...extra });
    }
    focus() { this.focused = true; }
  }
  const ids = [
    'calendarAnnotationDate', 'calendarAnnotationLabel', 'calendarAnnotationFontSize',
    'calendarAnnotationColor', 'calendarAnnotationPosition', 'calendarAnnotationLabelHint',
    'calendarAnnotationsList', 'calendarAnnotationCount', 'calendarAnnotationsSummary',
    'calendarAnnotationEditorTitle', 'calendarAnnotationEditorNote', 'calendarAnnotationSubmit',
    'calendarAnnotationCancel', 'calendarAnnotationStatus', 'calendarAnnotationPreview',
    'calendarAnnotationPreviewDate', 'calendarAnnotationPreviewMonth', 'calendarAnnotationPreviewWeekday',
    'calendarAnnotationPreviewLabel', 'calendarAnnotationPreviewDot', 'calendarAnnotationPreviewLunar',
    'calendarAnnotationPreviewNote', 'calendarAnnotationColorHint',
    'calendarAnnotationResourceCanvas',
  ];
  const elements = Object.fromEntries(ids.map(id => [id, new Element()]));
  ['calendarAnnotationFontSize', 'calendarAnnotationColor', 'calendarAnnotationPosition'].forEach(id => {
    elements[id].value = '0';
  });
  const values = new Map([['epd_calendar_annotations_v1', JSON.stringify(saved)]]);
  const logs = [];
  const annotations = load({
    document: { getElementById: id => elements[id] || null, createElement: tag => new Element(tag) },
    localStorage: { getItem: key => values.get(key) || null, setItem: (key, value) => values.set(key, value) },
    addLog: message => logs.push(message),
  });
  if (today) annotations.today = () => today;
  annotations.init();
  const field = (id, value, event = 'change') => {
    elements[id].value = value;
    elements[id].dispatch(event);
  };
  return { annotations, elements, values, logs, field };
}

test('local date validation rejects impossible and out-of-range dates without touching the list', () => {
  const { annotations, elements, field } = editorFixture();
  for (const date of ['', '2026-02-29', '2026-04-31', '2026-13-01', '1999-12-31', '2100-01-01', '2026-1-01']) {
    field('calendarAnnotationDate', date);
    annotations.addOrUpdate();
    assert.equal(annotations.annotations.length, 0, date);
    assert.ok(elements.calendarAnnotationStatus.classList.contains('error'));
  }
  assert.equal(annotations.dateParts('2000-02-29').day, 29);
  assert.equal(annotations.dateParts('2028-02-29').weekday, '周二');
  assert.equal(annotations.dateParts('2099-12-31').day, 31);
  field('calendarAnnotationDate', '2028-02-29');
  field('calendarAnnotationLabel', '休', 'input');
  annotations.addOrUpdate();
  assert.equal(annotations.annotations.length, 1);
  assert.equal(elements.calendarAnnotationStatus.classList.contains('error'), false);
});

test('new editor starts with today and a four-column empty list without a fabricated lunar date', () => {
  const { annotations, elements } = editorFixture();
  assert.equal(elements.calendarAnnotationDate.value, annotations.today());
  assert.equal(elements.calendarAnnotationCount.textContent, '0 / 64');
  assert.equal(elements.calendarAnnotationsSummary.textContent, '共 0 条');
  assert.equal(elements.calendarAnnotationsList.children[0].children[0].colSpan, 4);
  assert.equal(elements.calendarAnnotationPreviewLabel.hidden, true);
  assert.equal(elements.calendarAnnotationPreviewDot.hidden, false);
  assert.equal(elements.calendarAnnotationPreviewLunar.hidden, false);
  assert.equal(elements.calendarAnnotationCancel.hidden, true);
});

test('4.2 uses a fixed-font annotation illustration instead of the 7.5 resource canvas', () => {
  const { annotations, elements, field } = editorFixture();
  let fullPreviews = 0;
  annotations.renderResourcePreview = () => { ++fullPreviews; };
  const pending = annotations._resourcePreviewToken || 0;
  annotations.setCompactPreview(true);
  field('calendarAnnotationFontSize', '12');
  assert.equal(elements.calendarAnnotationResourceCanvas.hidden, true);
  assert.equal(elements.calendarAnnotationPreview.hidden, false);
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), 'small');
  assert.match(elements.calendarAnnotationPreviewNote.textContent, /中文标注使用大字号/);
  assert.equal(elements.calendarAnnotationFontSize.value, '12');
  assert.ok(annotations._resourcePreviewToken > pending);
  assert.equal(fullPreviews, 0);
  field('calendarAnnotationLabel', '休', 'input');
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), 'large');
  annotations.setCompactPreview(false);
  assert.equal(elements.calendarAnnotationResourceCanvas.hidden, false);
  assert.equal(elements.calendarAnnotationPreview.hidden, true);
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), 'large');
  assert.equal(fullPreviews, 1);
});

test('preview follows firmware rules for below labels, corner labels and dot-only annotations', () => {
  const { elements, field } = editorFixture();
  const preview = elements.calendarAnnotationPreview;
  field('calendarAnnotationDate', '2026-10-05');
  field('calendarAnnotationLabel', '休班', 'input');
  assert.equal(elements.calendarAnnotationPreviewDate.textContent, '05');
  assert.equal(elements.calendarAnnotationPreviewMonth.textContent, '2026 年 10 月');
  assert.equal(elements.calendarAnnotationPreviewWeekday.textContent, '星期一');
  assert.equal(elements.calendarAnnotationPreviewLabel.textContent, '休班');
  assert.equal(elements.calendarAnnotationPreviewLabel.hidden, false);
  assert.equal(elements.calendarAnnotationPreviewLunar.hidden, true);
  assert.equal(elements.calendarAnnotationPreviewDot.hidden, false);
  field('calendarAnnotationPosition', '1');
  assert.equal(preview.getAttribute('data-position'), 'corner');
  assert.equal(elements.calendarAnnotationLabel.value, '休');
  assert.match(elements.calendarAnnotationLabelHint.textContent, /右上角最多 1 字/);
  assert.equal(elements.calendarAnnotationPreviewLunar.hidden, false);
  assert.equal(elements.calendarAnnotationPreviewDot.hidden, false);
  assert.equal(elements.calendarAnnotationPreviewDot.getAttribute('data-side'), 'left');
  assert.match(elements.calendarAnnotationPreviewNote.textContent, /左上角显示红点/);
  field('calendarAnnotationLabel', '', 'input');
  assert.equal(elements.calendarAnnotationPreviewLabel.hidden, true);
  assert.equal(elements.calendarAnnotationPreviewLunar.hidden, false);
  assert.equal(elements.calendarAnnotationPreviewDot.hidden, false);
  assert.equal(elements.calendarAnnotationPreviewDot.getAttribute('data-side'), 'right');
  assert.match(elements.calendarAnnotationPreviewNote.textContent, /只显示红点/);
});

test('preview reflects font and ink choices and explains low-contrast white text', () => {
  const { elements, field } = editorFixture([], '2026-10-04');
  field('calendarAnnotationDate', '2026-10-05');
  field('calendarAnnotationLabel', '休', 'input');
  for (const [value, name] of [['0', 'follow'], ['9', 'small'], ['12', 'large']]) {
    field('calendarAnnotationFontSize', value);
    assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), name);
  }
  for (const [value, name] of [['0', 'black'], ['1', 'white'], ['2', 'red']]) {
    field('calendarAnnotationColor', value);
    assert.equal(elements.calendarAnnotationPreview.getAttribute('data-color'), name);
    assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('不易辨认'), value === '1');
  }
  field('calendarAnnotationDate', '');
  assert.equal(elements.calendarAnnotationPreviewDate.textContent, '—');
  assert.equal(elements.calendarAnnotationPreviewMonth.textContent, '请选择日期');
});

test('today red below labels warn without changing the selected color or saved record', () => {
  const { annotations, elements, values, field } = editorFixture([], '2026-10-05');
  field('calendarAnnotationLabel', '休', 'input');
  field('calendarAnnotationColor', '2');
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-today'), 'true');
  assert.equal(elements.calendarAnnotationColorHint.hidden, false);
  assert.match(elements.calendarAnnotationColorHint.textContent, /当日.*不要选择红色/);
  assert.match(elements.calendarAnnotationPreviewNote.textContent, /红字.*背景重合/);
  assert.equal(elements.calendarAnnotationColor.value, '2');
  annotations.addOrUpdate();
  assert.equal(annotations.annotations[0].color, 2);
  assert.equal(JSON.parse(values.get(annotations.STORAGE_KEY))[0].color, 2);
  field('calendarAnnotationColor', '0');
  assert.equal(elements.calendarAnnotationColorHint.hidden, true);
  assert.equal(elements.calendarAnnotationColorHint.textContent, '');
});

test('red warning excludes corner labels, dot-only annotations and other dates', () => {
  const { elements, field } = editorFixture([], '2026-10-05');
  field('calendarAnnotationLabel', '班', 'input');
  field('calendarAnnotationColor', '2');
  assert.equal(elements.calendarAnnotationColorHint.hidden, false);
  field('calendarAnnotationPosition', '1');
  assert.equal(elements.calendarAnnotationColorHint.hidden, true);
  assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('背景重合'), false);
  field('calendarAnnotationPosition', '0');
  field('calendarAnnotationLabel', '', 'input');
  assert.equal(elements.calendarAnnotationColorHint.hidden, true);
  assert.equal(elements.calendarAnnotationPreviewDot.hidden, false);
  field('calendarAnnotationLabel', '休', 'input');
  for (const date of ['2026-10-04', '2026-10-06', '2026-11-05', '2027-10-05', '']) {
    field('calendarAnnotationDate', date);
    assert.equal(elements.calendarAnnotationColorHint.hidden, true, date);
    assert.equal(elements.calendarAnnotationPreview.getAttribute('data-today'), 'false', date);
    assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('背景重合'), false, date);
  }
});

test('white text has a contrast hint only for below labels on other dates', () => {
  const { elements, field } = editorFixture([], '2026-10-05');
  field('calendarAnnotationLabel', '休', 'input');
  field('calendarAnnotationColor', '1');
  assert.equal(elements.calendarAnnotationColorHint.hidden, true);
  assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('不易辨认'), false);
  field('calendarAnnotationPosition', '1');
  assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('不易辨认'), false);
  field('calendarAnnotationPosition', '0');
  field('calendarAnnotationDate', '2026-10-06');
  assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('不易辨认'), true);
});

test('preview follows device small-font fallback for ASCII letters while large digits and Chinese remain large', () => {
  const { elements, field } = editorFixture();
  field('calendarAnnotationFontSize', '12');
  field('calendarAnnotationLabel', 'A休', 'input');
  assert.equal(elements.calendarAnnotationFontSize.value, '12');
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), 'small');
  assert.match(elements.calendarAnnotationPreviewNote.textContent, /英文字母.*小字号/);
  field('calendarAnnotationLabel', '123456789', 'input');
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), 'large');
  assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('英文字母'), false);
  field('calendarAnnotationLabel', '春节休', 'input');
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), 'large');
  assert.equal(elements.calendarAnnotationPreviewNote.textContent.includes('英文字母'), false);
  field('calendarAnnotationFontSize', '0');
  field('calendarAnnotationLabel', 'x班', 'input');
  assert.equal(elements.calendarAnnotationPreview.getAttribute('data-font'), 'small');
});

test('IME composition is preserved until completion then clamped at a UTF-8 character boundary', () => {
  const { annotations, elements, field } = editorFixture();
  const label = elements.calendarAnnotationLabel;
  label.dispatch('compositionstart');
  label.value = '春节休班';
  label.dispatch('input', { isComposing: true });
  assert.equal(label.value, '春节休班');
  annotations.addOrUpdate();
  assert.equal(annotations.annotations.length, 0);
  assert.match(elements.calendarAnnotationStatus.textContent, /完成标签输入/);
  label.dispatch('compositionend');
  assert.equal(label.value, '春节休');
  assert.match(elements.calendarAnnotationLabelHint.textContent, /已用 9\/9 字节/);
  annotations.addOrUpdate();
  assert.equal(annotations.annotations[0].label, '春节休');
  label.value = '12休班AB';
  label.dispatch('input');
  assert.equal(label.value, '12休班A');

  field('calendarAnnotationPosition', '1');
  label.dispatch('compositionstart');
  label.value = '春节';
  label.dispatch('input', { isComposing: true });
  assert.equal(label.value, '春节');
  assert.equal(elements.calendarAnnotationPreviewLabel.textContent, '春');
  label.dispatch('compositionend');
  assert.equal(label.value, '春');
  field('calendarAnnotationLabel', '国庆节', 'input');
  assert.equal(label.value, '国');
  annotations.addOrUpdate();
  assert.equal(annotations.unpack(annotations.pack())[0].label, '国');
});

test('editing another date keeps date-based upsert semantics and cancellation preserves the list', () => {
  const { annotations, elements, values, field } = editorFixture([
    { date: '2026-10-01', label: '休', fontSize: 0, color: 0, position: 0 },
    { date: '2026-10-02', label: '班', fontSize: 9, color: 2, position: 1 },
  ]);
  annotations.editAt(0);
  assert.equal(annotations._editingDate, '2026-10-01');
  assert.equal(elements.calendarAnnotationSubmit.textContent, '更新标注');
  assert.ok(elements.calendarAnnotationsList.children[0].classList.contains('editing'));
  field('calendarAnnotationDate', '2026-10-03');
  field('calendarAnnotationLabel', '春节', 'input');
  assert.match(elements.calendarAnnotationEditorNote.textContent, /原日期 2026-10-01 保留/);
  annotations.addOrUpdate();
  assert.deepEqual(Array.from(annotations.annotations, item => item.date), ['2026-10-01', '2026-10-02', '2026-10-03']);
  annotations.editAt(0);
  field('calendarAnnotationDate', '2026-10-02');
  field('calendarAnnotationLabel', '休班', 'input');
  assert.match(elements.calendarAnnotationEditorNote.textContent, /将更新/);
  annotations.addOrUpdate();
  assert.equal(annotations.annotations.length, 3);
  assert.equal(annotations.annotations[0].label, '休');
  assert.equal(annotations.annotations[1].label, '休班');
  assert.equal(JSON.parse(values.get(annotations.STORAGE_KEY))[1].label, '休班');
  const before = JSON.stringify(annotations.annotations);
  field('calendarAnnotationLabel', '元旦', 'input');
  annotations.cancelEdit();
  assert.equal(JSON.stringify(annotations.annotations), before);
  assert.equal(annotations._editingDate, null);
  assert.equal(elements.calendarAnnotationLabel.value, '');
  assert.equal(elements.calendarAnnotationDate.value, annotations.today());
  assert.equal(elements.calendarAnnotationFontSize.value, '0');
  assert.equal(elements.calendarAnnotationColor.value, '0');
  assert.equal(elements.calendarAnnotationPosition.value, '0');
  assert.equal(elements.calendarAnnotationCancel.hidden, true);
});

test('removing a different row and rendering device data preserves an in-progress local draft', () => {
  const { annotations, elements, field } = editorFixture([
    { date: '2026-10-01', label: '休', fontSize: 0, color: 0, position: 0 },
    { date: '2026-10-02', label: '班', fontSize: 9, color: 2, position: 1 },
  ]);
  annotations.editAt(0);
  field('calendarAnnotationLabel', '元旦', 'input');
  annotations.removeAt(1);
  assert.equal(elements.calendarAnnotationLabel.value, '元旦');
  assert.equal(elements.calendarAnnotationDate.value, '2026-10-01');
  assert.equal(annotations._editingDate, '2026-10-01');
  annotations.render();
  assert.equal(elements.calendarAnnotationLabel.value, '元旦');
  annotations.removeAt(0);
  assert.equal(elements.calendarAnnotationLabel.value, '元旦');
  assert.equal(annotations._editingDate, null);
  assert.equal(elements.calendarAnnotationSubmit.textContent, '添加标注');
});

test('list entries use text nodes, four cells and named edit and delete buttons', () => {
  const malicious = '<img src=x onerror=alert(1)>';
  const { annotations, elements } = editorFixture([
    { date: '2026-10-05', label: malicious, fontSize: 12, color: 2, position: 1 },
  ]);
  const row = elements.calendarAnnotationsList.children[0];
  assert.equal(row.children.length, 4);
  assert.equal(row.children[0].textContent, '2026-10-05周一');
  assert.equal(row.children[1].children[0].textContent, malicious);
  assert.equal(row.children[1].children[0].children.length, 0);
  const chips = row.children[2].children;
  assert.deepEqual(chips.map(chip => chip.textContent), ['右上角', '大', '红字']);
  assert.equal(chips[2].getAttribute('data-color'), '2');
  const [edit, remove] = row.children[3].children;
  assert.equal(edit.type, 'button');
  assert.match(edit.getAttribute('aria-label'), /编辑 2026-10-05/);
  assert.equal(remove.type, 'button');
  assert.equal(remove.classList.contains('danger'), true);
  edit.onclick({ stopPropagation() {} });
  assert.equal(annotations._editingDate, '2026-10-05');
  remove.onclick({ stopPropagation() {} });
  assert.equal(annotations.annotations.length, 0);
});

test('label failures and record limits report locally without replacing existing records', () => {
  const { annotations, elements, field } = editorFixture();
  field('calendarAnnotationDate', '2026-10-05');
  field('calendarAnnotationLabel', '😀', 'input');
  annotations.addOrUpdate();
  assert.equal(annotations.annotations.length, 0);
  assert.match(elements.calendarAnnotationStatus.textContent, /暂不支持/);
  field('calendarAnnotationLabel', '休', 'input');
  annotations.annotations = Array.from({ length: 64 }, (_, index) => ({
    date: `2026-${String(1 + Math.floor(index / 28)).padStart(2, '0')}-${String(1 + index % 28).padStart(2, '0')}`,
    label: '班', fontSize: 0, color: 0, position: 0,
  }));
  annotations.addOrUpdate();
  assert.equal(annotations.annotations.length, 64);
  assert.match(elements.calendarAnnotationStatus.textContent, /最多保存 64 条/);
  field('calendarAnnotationDate', '2026-01-01');
  annotations.addOrUpdate();
  assert.equal(annotations.annotations.length, 64);
  assert.equal(annotations.annotations[0].label, '休');
  assert.equal(elements.calendarAnnotationStatus.classList.contains('error'), false);
});
