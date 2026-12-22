'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const base = require('../html/js/todo_calendar.js');
const planner = require('../html/js/todo_planner.js');
const day = 86400;
const source = { id: 1, text: '例会', completed: false, resident: false,
  start: base.parseTime('2028-01-31T23:30'), end: base.parseTime('2028-02-01T00:30') };
function draft(items = []) {
  return { ...base, items, _selected: new Set(), _revision: 0, _editingId: null,
    changed() { this._revision++; }, requireDevice: () => true, deviceId: () => 'a' };
}
const ics = (...entries) => 'BEGIN:VCALENDAR\r\n' + entries.map(entry => 'BEGIN:VEVENT\r\n' +
  entry + '\r\nEND:VEVENT\r\n').join('') + 'END:VCALENDAR\r\n';

test('repeat retains wall time, skips invalid months and validates the last date', () => {
  const todo = draft();
  const items = planner.repeat(todo, source, 'MONTHLY', 3);
  assert.deepEqual(items.map(i => todo.displayTime(i.start)), ['2028-01-31 23:30','2028-03-31 23:30','2028-05-31 23:30']);
  assert(items.every(i => i.end - i.start === 3600));
  assert.equal(planner.repeat(todo, source, 'WEEKLY', 2)[1].start, source.start + 7 * day);
  assert.equal(todo.displayTime(planner.repeat(todo, source, 'DAILY', 30)[29].start), '2028-02-29 23:30');
  assert.throws(() => planner.repeat(todo, { ...source, start: '2099-12-31T12:00', end: '2099-12-31T13:00' }, 'DAILY', 2), /2099/);
  assert.throws(() => planner.repeat(todo, source, 'DAILY', 33), /32/);
});

test('append deduplicates, preserves old records, handles ID wrap and never partially fills a Lite draft', () => {
  const todo = draft([{ ...source, id: 0xffffffff }]);
  todo.recordLimit = () => 8;
  const items = planner.repeat(todo, source, 'DAILY', 9);
  assert.throws(() => planner.append(todo, items), /剩余/);
  assert.equal(todo.items.length, 1);
  assert.equal(planner.append(todo, items.slice(0,8)), 7);
  assert.equal(new Set(todo.items.map(i => i.id)).size, 8);
  assert.equal(todo.unpack(todo.pack()).items.length, 8);
  assert.throws(() => planner.append(todo, items.slice(0,1)), /重复/);
  todo.supportsTiming = () => false;
  assert.throws(() => planner.append(todo, items), /常驻/);
});

test('batch changes are atomic, match selected rows and leave resident records alone', () => {
  const todo = draft([source, { ...source, id:2, resident:true, start:0, end:0 },{...source,id:3}]);
  todo._selected = new Set([1,2]);
  todo._batchMode = true;
  assert.equal(planner.shift(todo, -1, 30), 1);
  assert.equal(todo.items[0].start, source.start - day + 1800);
  assert.equal(todo.items[1].start, 0);
  assert.equal(todo.items[2].start, source.start);
  todo._editingId = 1;
  assert.throws(() => planner.shift(todo, 1), /编辑/);
  todo._editingId = null;
  planner.shift(todo, 0, 0, true);
  assert(todo.items[0].resident && todo.items[0].end === 0);
  assert.equal(todo._revision, 2);
});

test('ICS accepts escaped, folded, timed and all-day events, ignores alarms and duplicate entries', () => {
  const row = 'SUMMARY:出行\\,第一\r\n 天\r\nDTSTART;VALUE=DATE:20280229\r\nDTEND;VALUE=DATE:20280301\r\nBEGIN:VALARM\r\nSUMMARY:提醒\r\nEND:VALARM';
  const result = planner.parseICS(draft(), ics(row,row,'SUMMARY:检查\nDTSTART:20280301T090000\nDURATION:PT1H15M\nRRULE:FREQ=WEEKLY;COUNT=2'));
  assert.equal(result.events[0].text, '出行,第一天');
  assert.equal(result.events[0].end-result.events[0].start, day);
  assert.equal(result.events[1].end-result.events[1].start, 4500);
  assert.equal(result.events.length, 3);
  assert.equal(result.duplicates, 1);
  assert.deepEqual(result.skipped, []);
});

test('UTC and named time zones resolve to the same browser-local clock', () => {
  const result = planner.parseICS(draft(), ics('SUMMARY:UTC\nDTSTART:20280702T010000Z',
    'SUMMARY:上海\nDTSTART;TZID=Asia/Shanghai:20280702T090000',
    'SUMMARY:纽约\nDTSTART;TZID=America/New_York:20280701T210000'));
  assert.equal(result.events.length, 3);
  for (const item of result.events) assert.equal(item.start,base.localNow(new Date('2028-07-02T01:00:00Z')));
});

test('ICS rejects malformed files and reports unsupported entries without changing a draft', () => {
  const todo = draft([source]);
  const first = 'SUMMARY:待办\nDTSTART:20280101T090000\n';
  const result = planner.parseICS(todo, ics(first+'RRULE:FREQ=WEEKLY;BYDAY=MO', first+'STATUS:CANCELLED',
    first+'DURATION:PT10S', first+'EXDATE:20280102T090000', 'SUMMARY:🍰\nDTSTART:20280101T100000'));
  assert.equal(result.events.length, 0);
  assert.equal(result.skipped.length, 5);
  assert.deepEqual(todo.items, [source]);
  assert.throws(() => planner.parseICS(todo, 'BEGIN:VCALENDAR\nBEGIN:VEVENT'), /完整/);
  assert.throws(() => planner.parseICS(todo, 'x'.repeat(1048577)), /1 MiB/);
});

test('comparison uses the serialized device draft, shows removals, changes, additions and settings without writing', async () => {
  const todo = draft([{ ...source, completed:true },{ ...source, id:3,text:'新任务' }]);
  const old = draft([source, { ...source, id:2,text:'旧任务' }]);
  old.limit = 2;
  const snapshot = todo.pack();
  const output = {};
  global.ExternalResourceInstaller = { readTodo: async () => old.pack() };
  try {
    await planner.compareDevice(todo, output);
    assert.match(output.textContent,/修改.*已完成/);
    assert.match(output.textContent,/删除.*旧任务/);
    assert.match(output.textContent,/新增.*新任务/);
    assert.match(output.textContent,/显示条数/);
    assert.deepEqual(todo.pack(),snapshot);
    global.ExternalResourceInstaller.readTodo = async () => { todo.changed(); return null; };
    await planner.compareDevice(todo, output);
    assert.match(output.textContent,/重新比较/);
  } finally { delete global.ExternalResourceInstaller; }
});

test('Lite capacity counts unique supplemental glyphs and comparison reads record 5 only', async () => {
  const todo = draft([source]);
  todo.usesInternalStorage = todo.supportsTiming = () => true;
  global.litePersonalCodepoints = () => [20363,20250];
  global.liteTodoEstimate = bytes => ({ bytes:bytes.length + 42, max:1548 });
  global.litePersonalRead = async id => { assert.equal(id, 5); return todo.packForDevice(); };
  try {
    assert.match(planner.capacity(todo,todo.items), /1 \/ 8 条.*143 \/ 1548 B.*2 个字模/);
    const output = {};
    await planner.compareDevice(todo,output);
    assert.match(output.textContent,/无差异/);
  } finally {
    delete global.litePersonalCodepoints;
    delete global.liteTodoEstimate;
    delete global.litePersonalRead;
  }
});

test('ICS skips an entire series when another VEVENT cancels an occurrence', () => {
  const master = 'UID:series1\nSUMMARY:例会\nDTSTART:20280301T090000\nRRULE:FREQ=DAILY;COUNT=3';
  const exception = 'UID:series1\nRECURRENCE-ID:20280302T090000\nSTATUS:CANCELLED';
  for (const pair of [[master,exception],[exception,master]]) {
    const result = planner.parseICS(draft(), ics(...pair, 'SUMMARY:保留\nDTSTART:20280306T080000'));
    assert.deepEqual(result.events.map(item => item.text), ['保留']);
    assert.equal(result.skipped.length, 2);
  }
  assert.throws(() => planner.parseICS(draft(), ics(master).replace('BEGIN:VEVENT', 'METHOD:CANCEL\r\nBEGIN:VEVENT')), /取消/);
});

test('Lite bulk insertion checks glyph bytes before mutating the draft', () => {
  const todo = draft([source]);
  todo.usesInternalStorage = todo.supportsTiming = () => true;
  global.liteTodoEstimate = () => ({bytes:1550, max:1548});
  try {
    assert.throws(() => planner.append(todo, [{ ...source, text:'新任务' }]), /超出.*2 B/);
    assert.deepEqual(todo.items, [source]);
    global.liteTodoEstimate = () => ({bytes:1548, max:1548});
    assert.equal(planner.append(todo, [{ ...source, text:'新任务' }]), 1);
  } finally { delete global.liteTodoEstimate; }
});
