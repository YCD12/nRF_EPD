const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function fixture(lite = false) {
  const elements = new Map(), calls = [];
  const el = id => {
    if (!elements.has(id)) elements.set(id, {addEventListener(event, fn) { this[event] = fn; }});
    return elements.get(id);
  };
  let owner;
  const ops = {
    begin() { assert(!owner); return owner = {}; },
    assert(token) { assert(token && token === owner); },
    end(token) { this.assert(token); owner = null; },
  };
  const record = name => async token => { ops.assert(token); calls.push(name); return true; };
  const ctx = {
    Uint8Array, document: {getElementById: el}, DeviceOperations: ops, confirm: () => true,
    Intl: {DateTimeFormat: class { format() { return '2026'; } }},
    ChinaHolidays: {fetchYear: async year => ({table:{year}}), validateTable: t => t},
    TodoCalendar: {
      items: [{}], assertEditorApplied() {}, packForDevice: () => Uint8Array.of(1),
      usesInternalStorage: () => lite, save: record('tasks')
    },
    CalendarAnnotations: {
      annotations: [{}], draftState: () => ({}), pack: items => Uint8Array.of(items ? 1 : 2),
      readDeviceAnnotations: async () => [], saveOperation: record('labels')
    },
    ExternalResourceInstaller: {readTodo: async () => Uint8Array.of(1)},
    litePersonalRead: async (id, token) => { ops.assert(token); assert.equal(id, 5); return null; }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../html/js/calendar_sync.js'), 'utf8'), ctx);
  ctx.CalendarSync.updateConnection({ready:true, modern:true, generation:1, deviceId:'a',
    name:'EPD', tasks:true, labels:true, lite, full:!lite, syncClock:record('clock'),
    readInventory:async token => {
      ops.assert(token);
      return {covers:()=>true, differs:()=>false, matchesHoliday:()=>true};
    }});
  for (const id of ['syncClockOnly', 'syncTasks', 'syncLabels']) el(id).checked = true;
  el('syncCenter').change();
  return {ctx, el, calls, async run() {
    await el('syncSelected').click();
    assert(!owner);
    return el('syncResult').textContent;
  }};
}

test('batch compares before writing and shares one connection across steps', async () => {
  const f = fixture();
  assert.match(await f.run(), /待办一致/);
  assert.deepEqual(f.calls, ['clock', 'labels']);
  const lite = fixture(true);
  await lite.run();
  assert.deepEqual(lite.calls, ['clock', 'tasks', 'labels']);
});

test('annual sync reuses one clock confirmation and stops on offline failure', async () => {
  for (const offline of [false, true]) {
    const f = fixture(true);
    f.el('syncAnnual').checked = true;
    f.el('syncCenter').change();
    assert(f.el('syncClockOnly').disabled);
    if (offline) f.ctx.ChinaHolidays.fetchYear = async () => { throw Error('offline'); };
    assert.match(await f.run(), offline ? /已停止/ : /日历已核对/);
    assert.deepEqual(f.calls, offline ? ['clock'] : ['clock', 'tasks', 'labels']);
  }
});

test('cancel, empty draft, edited form and failed reads leave data untouched', async () => {
  for (const setup of [
    c => c.confirm = () => false,
    c => c.TodoCalendar.items = [],
    c => c.CalendarAnnotations.draftState = () => ({editing:true}),
    c => c.CalendarAnnotations.readDeviceAnnotations = async () => false,
    c => c.ExternalResourceInstaller.readTodo = async () => false,
  ]) {
    const f = fixture();
    setup(f.ctx);
    assert.match(await f.run(), /已停止|已取消/);
    assert.deepEqual(f.calls, []);
  }
});

test('a changed draft or connection stops the batch before the next write', async () => {
  const skipped = fixture();
  skipped.ctx.CalendarAnnotations.readDeviceAnnotations = async () => {
    skipped.ctx.TodoCalendar.packForDevice = () => Uint8Array.of(2);
    return [];
  };
  assert.match(await skipped.run(), /待办已修改/);
  assert.deepEqual(skipped.calls, []);
  const f = fixture(true);
  f.ctx.TodoCalendar.save = async () => {
    f.ctx.CalendarAnnotations.pack = () => Uint8Array.of(9);
    return true;
  };
  assert.match(await f.run(), /标注已修改/);
  assert.deepEqual(f.calls, ['clock']);
  const g = fixture();
  g.ctx.ExternalResourceInstaller.readTodo = async () => {
    g.ctx.CalendarSync.updateConnection({ready:false, generation:2});
    return null;
  };
  assert.match(await g.run(), /连接已变化/);
  assert.deepEqual(g.calls, []);
  assert.equal(g.el('syncTasks').checked, false);
});
