'use strict';
// Regression tests for the batch-1 review fixes (task-21):
//  1. main.js canvasHasContent() recognises a restored base bitmap.
//  2. paint.js re-syncs the optional CanvasView after restore/undo.
//  3. todo_calendar.js prunes/clears the batch selection when the list is replaced.
//  4. crop.js lets Ctrl/⌘+wheel reach the browser page zoom.
// These run in Node with small DOM stubs, mirroring tests/test_image_workspace.cjs
// and tests/test_todo_calendar_web.cjs.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(ROOT, 'html/js', name), 'utf8');

function context(extra = {}) {
  const sandbox = {
    console, setTimeout, clearTimeout, Promise, JSON, Math, Date, Set, Map,
    Uint8Array, Uint8ClampedArray, TextEncoder, TextDecoder,
    document: { readyState: 'test', hidden: false, addEventListener() {}, getElementById: () => null },
    ...extra,
  };
  return vm.createContext(sandbox);
}
const run = (ctx, code) => vm.runInContext(code, ctx);

/* ------------------------------------------------------------------ */
/* 1. canvasHasContent()                                                */
/* ------------------------------------------------------------------ */
function canvasFixture() {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { files: [], value: '' });
    return elements.get(id);
  };
  const ctx = context({
    window: {},
    document: { readyState: 'test', addEventListener() {}, getElementById: element },
  });
  run(ctx, read('main.js'));
  run(ctx, 'paintManager = null; cropManager = null;');
  const emptyPaint = `paintManager = { lineSegments: [], textElements: [], todoItems: [], legacyTodoItems: [],
    scheduleData: null, baseImageData: null, baseImageUrl: null, processedBaseImageData: null };`;
  return { ctx, element, emptyPaint };
}

test('canvasHasContent() is false for a truly empty canvas', () => {
  const f = canvasFixture();
  run(f.ctx, f.emptyPaint);
  assert.equal(run(f.ctx, 'canvasHasContent()'), false);
});

test('canvasHasContent() treats a restored base bitmap as content', () => {
  for (const field of ['baseImageData', 'baseImageUrl', 'processedBaseImageData']) {
    const f = canvasFixture();
    run(f.ctx, f.emptyPaint);
    run(f.ctx, `paintManager.${field} = { width: 400, height: 300 };`);
    assert.equal(run(f.ctx, 'canvasHasContent()'), true, field);
    // Restored legacy caches keep the input empty; it must not matter.
    assert.deepEqual(f.element('imageFile').files, []);
  }
});

test('canvasHasContent() keeps the existing file/vector/crop/schedule checks', () => {
  const f = canvasFixture();
  run(f.ctx, f.emptyPaint);
  f.element('imageFile').files = [{ name: 'photo.png' }];
  assert.equal(run(f.ctx, 'canvasHasContent()'), true, 'file input');
  f.element('imageFile').files = [];
  run(f.ctx, 'paintManager.lineSegments = [{ type: "dot" }];');
  assert.equal(run(f.ctx, 'canvasHasContent()'), true, 'vectors');
  run(f.ctx, f.emptyPaint);
  run(f.ctx, 'paintManager.scheduleData = { rows: 1 };');
  assert.equal(run(f.ctx, 'canvasHasContent()'), true, 'schedule');
  run(f.ctx, `paintManager = null; cropManager = { isCropMode: () => true };`);
  assert.equal(run(f.ctx, 'canvasHasContent()'), true, 'crop mode');
});

/* ------------------------------------------------------------------ */
/* 2. paint.js -> CanvasView.refresh()                                  */
/* ------------------------------------------------------------------ */
function paintFixture() {
  const refreshCalls = [];
  const storage = new Map();
  const canvas = {
    width: 16, height: 16, style: {},
    parentNode: { classList: { contains: () => false, add() {}, remove() {} } },
    classList: { contains: () => false },
    closest: () => null,
    addEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 16, height: 16 }),
  };
  const ctx2d = {
    save() {}, restore() {}, setTransform() {}, clearRect() {}, fillRect() {}, beginPath() {},
    moveTo() {}, lineTo() {}, stroke() {}, arc() {}, fill() {}, drawImage() {}, putImageData() {},
    getImageData: () => ({ width: 16, height: 16, data: new Uint8ClampedArray(16 * 16 * 4) }),
  };
  const sandbox = context({
    window: { CanvasView: { refresh: () => refreshCalls.push(true) } },
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    document: {
      readyState: 'test', hidden: false, getElementById: () => null, addEventListener() {},
      createElement: () => ({ width: 16, height: 16, style: {}, getContext: () => ctx2d }),
      body: { appendChild() {} },
    },
  });
  sandbox.__canvas = canvas;
  sandbox.__ctx = ctx2d;
  run(sandbox, read('paint.js'));
  run(sandbox, 'globalThis.__pm = new PaintManager(__canvas, __ctx);');
  run(sandbox, `
    __pm.redrawAll = () => {};
    __pm.syncUI = () => {};
    __pm.saveToHistory = () => {};
    __pm.saveCanvasToLocalStorage = () => {};
    __pm.updateUndoRedoButtons = () => {};
    __pm.updateSelectionOverlay = () => {};
    __pm.renderTodoList = () => {};
    __pm.cancelTextPlacement = () => {};
    __pm.syncUI = () => {};
  `);
  return { sandbox, storage, refreshCalls, canvas };
}

test('loadCanvasFromLocalStorage() refreshes CanvasView after a restored canvas', () => {
  const f = paintFixture();
  const state = { version: 2, width: 16, height: 16, baseDataUrl: null, imageAdjustments: null,
    textElements: [], lineSegments: [], todoItems: [], schedule: null, orientation: 0 };
  f.storage.set('canvasState', JSON.stringify(state));
  const restored = run(f.sandbox, '__pm.loadCanvasFromLocalStorage()');
  assert.equal(restored, true);
  assert.equal(f.refreshCalls.length, 1);
  assert.equal(run(f.sandbox, '__pm.canvas.width'), 16);
});

test('undo/redo refresh CanvasView after restoring a history state', () => {
  const f = paintFixture();
  const state = (lineSegments) => ({ width: 16, height: 16, baseImageData: null,
    processedBaseImageData: null, imageAdjustments: null, textElements: [], lineSegments,
    todoItems: [], schedule: {}, orientation: 0 });
  run(f.sandbox, `__pm.historyStack = ${JSON.stringify([state([]), state([{ type: 'dot', x: 1, y: 1, size: 2, color: '#000000' }])])};
    __pm.historyStep = 1;`);
  run(f.sandbox, '__pm.undo();');
  assert.equal(f.refreshCalls.length, 1, 'undo');
  assert.equal(run(f.sandbox, '__pm.lineSegments.length'), 0);
  run(f.sandbox, '__pm.redo();');
  assert.equal(f.refreshCalls.length, 2, 'redo');
  assert.equal(run(f.sandbox, '__pm.lineSegments.length'), 1);
});

test('refreshCanvasView() tolerates a page without CanvasView', () => {
  const f = paintFixture();
  run(f.sandbox, 'delete window.CanvasView;');
  assert.doesNotThrow(() => run(f.sandbox, '__pm.refreshCanvasView();'));
});

/* ------------------------------------------------------------------ */
/* 3. todo_calendar.js batch selection                                  */
/* ------------------------------------------------------------------ */
function todoFixture() {
  const builder = require(path.join(ROOT, 'html/js/resource_builder.js'));
  const uiModel = require(path.join(ROOT, 'html/js/ui_tools/ui_model.js'));
  const policy = require(path.join(ROOT, 'html/js/main.js'));
  const storage = new Map();
  const badge = { hidden: true };
  const sandbox = context({
    EPDResourceBuilder: builder,
    EPDResourceStore: require(path.join(ROOT, 'html/js/resource_store.js')),
    EPDUIModel: uiModel,
    EpdFirmwarePolicy: policy,
    localStorage: {
      getItem: key => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
    document: {
      readyState: 'test', hidden: false, addEventListener() {}, getElementById: id => id === 'todoUnsavedBadge' ? badge : null,
    },
    epdCharacteristic: {},
    bleDevice: { id: 'epd-fixture' },
    appVersion: policy.newWebMinVersion,
    ExternalResourceInstaller: { readTodo: async () => null, saveTodo: async () => true },
  });
  run(sandbox, read('todo_calendar.js'));
  const todo = sandbox.TodoCalendar;
  assert.ok(todo, 'TodoCalendar exported on globalThis');
  return { sandbox, todo, storage, badge };
}
const item = (id, text = `事项 ${id}`) => ({ id, text, start: 0, end: 0, resident: true, completed: false });
const backup = (ids) => JSON.stringify({ version: 1, limit: 5, fontSize: 12, leadMinutes: 10,
  retainMinutes: 5, items: ids.map(id => item(id)) });

test('pruneSelection() drops ids that are no longer in the list', () => {
  const { todo } = todoFixture();
  todo.items = [item(2)];
  todo._selected = new Set([2, 9]);
  todo.pruneSelection();
  assert.deepEqual([...todo._selected], [2]);
  todo.items = [];
  todo.pruneSelection();
  assert.deepEqual([...todo._selected], []);
});

test('render() prunes a stale selection before drawing batch rows', () => {
  const { todo } = todoFixture();
  todo.items = [item(3)];
  todo._selected = new Set([8]);
  todo.render();
  assert.deepEqual([...todo._selected], []);
  assert.equal(todo.selectedItems().length, 0);
});

test('importJSON() clears the batch selection when it replaces the list', () => {
  const { todo } = todoFixture();
  todo.items = [item(1), item(2)];
  todo._batchMode = true;
  todo._selected = new Set([1, 2]);
  todo.importJSON(backup([1, 7]));
  assert.deepEqual(todo.items.map(entry => entry.id), [1, 7]);
  assert.deepEqual([...todo._selected], [], 'explicit replacement clears selection');
  assert.equal(todo.selectedItems().length, 0);
  // A later item that reuses an old id must not be silently pre-selected.
  todo.items.push(item(2));
  todo.render();
  assert.deepEqual([...todo._selected], []);
});

test('loadFromDevice() replacement clears the batch selection', async () => {
  const { todo } = todoFixture();
  todo.items = [item(4), item(5)];
  todo._batchMode = true;
  todo._selected = new Set([4]);
  const ok = await todo.loadFromDevice();
  assert.equal(ok, true);
  assert.equal(todo.items.length, 0);
  assert.deepEqual([...todo._selected], []);
});

/* ------------------------------------------------------------------ */
/* 4. crop.js Ctrl/⌘+wheel pass-through                                 */
/* ------------------------------------------------------------------ */
function cropFixture() {
  const previews = [];
  const sandbox = context({
    document: { getElementById: () => null, addEventListener() {} },
    renderPhoto: preview => previews.push(preview),
    previews
  });
  run(sandbox, read('crop.js'));
  run(sandbox, 'globalThis.__crop = new CropManager({ style: {} }, { photo: { zoom: 1 } });');
  return sandbox;
}

test('Ctrl/⌘+wheel is left to the browser page zoom', () => {
  const sandbox = cropFixture();
  for (const modifier of ['ctrlKey', 'metaKey']) {
    run(sandbox, '__crop.backgroundZoom = 1;');
    const result = run(sandbox, `(() => {
      const prevented = [];
      const event = { deltaY: -1, ${modifier}: true, preventDefault: () => prevented.push(true) };
      __crop.handleBackgroundZoom(event);
      return { zoom: __crop.backgroundZoom, prevented: prevented.length };
    })()`);
    assert.equal(result.zoom, 1, modifier);
    assert.equal(result.prevented, 0, modifier);
    assert.equal(sandbox.previews.length, 0);
  }
});

test('plain wheel still zooms the crop image', () => {
  const sandbox = cropFixture();
  const result = run(sandbox, `(() => {
    __crop.backgroundZoom = 1;
    let prevented = 0;
    __crop.handleBackgroundZoom({ deltaY: -1, preventDefault: () => prevented++ });
    const zoomIn = __crop.paintManager.photo.zoom;
    __crop.handleBackgroundZoom({ deltaY: 1, preventDefault: () => prevented++ });
    return { zoomIn, zoomOut: __crop.paintManager.photo.zoom, prevented };
  })()`);
  assert.ok(result.zoomIn > 1);
  assert.equal(result.zoomOut, 1);
  assert.deepEqual(sandbox.previews, [true, true]);
  assert.equal(result.prevented, 2);
});

/* ------------------------------------------------------------------ */
/* 5. todo_calendar.js "not saved to device" badge                     */
/* ------------------------------------------------------------------ */
test('hasUnsavedChanges() flips on local edits and clears after save/read', async () => {
  const { todo, badge } = todoFixture();
  assert.equal(todo.hasUnsavedChanges(), false, 'a fresh draft starts synced');
  assert.equal(badge.hidden, true);

  todo.items = [item(1)];
  todo.changed();
  assert.equal(todo.hasUnsavedChanges(), true, 'local edit marks dirty');
  assert.equal(badge.hidden, false, 'badge is visible while dirty');

  // Real read-from-device path (fixture returns an empty device list) resyncs.
  assert.equal(await todo.loadFromDevice(), true);
  assert.equal(todo.hasUnsavedChanges(), false);
  assert.equal(badge.hidden, true);

  todo.items = [item(2)];
  todo.changed();
  assert.equal(todo.hasUnsavedChanges(), true);
  // Real save path: the fixture's saveTodo resolves true.
  assert.equal(await todo.save(), true);
  assert.equal(todo.hasUnsavedChanges(), false, 'successful save clears the badge');
  assert.equal(badge.hidden, true);

  // A later local edit flips it back on without needing another save.
  todo.items = [];
  todo.changed();
  assert.equal(todo.hasUnsavedChanges(), true);
  assert.equal(badge.hidden, false);
});

/* ------------------------------------------------------------------ */
/* 6. main.js Web Bluetooth support notice                             */
/* ------------------------------------------------------------------ */
function bleFixture({ bluetooth, secure = true } = {}) {
  const elements = new Map();
  const makeElement = () => ({
    children: [], childNodes: [], style: {}, disabled: false, title: '', textContent: '', innerHTML: '',
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener() {}, removeEventListener() {},
    setAttribute(name, value) { this.attributes = this.attributes || {}; this.attributes[name] = value; if (name === 'title') this.title = value; },
    appendChild(child) { this.childNodes.push(child); this.children.push(child); return child; },
    insertBefore(child) { this.childNodes.unshift(child); this.children.unshift(child); return child; },
    removeChild(child) {
      const nodeIndex = this.childNodes.indexOf(child); if (nodeIndex >= 0) this.childNodes.splice(nodeIndex, 1);
      const childIndex = this.children.indexOf(child); if (childIndex >= 0) this.children.splice(childIndex, 1);
    },
    remove() {},
    get firstChild() { return this.childNodes[0] || null; },
  });
  const register = id => { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); };
  const document = {
    readyState: 'test', hidden: false, addEventListener() {},
    createElement: () => makeElement(),
    createTextNode: text => ({ textContent: text }),
    getElementById: id => elements.get(id) || null,
  };
  // The real page always has these nodes; create them up front so the notice
  // and the disabled-state assertions are meaningful.
  register('deviceConnection');
  register('connectbutton');
  register('reconnectbutton');
  const sandbox = context({
    document,
    navigator: bluetooth === undefined ? {} : { bluetooth },
    isSecureContext: secure,
    window: {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  run(sandbox, read('main.js'));
  return { sandbox, elements, document, register };
}

test('without Web Bluetooth: notice shown, connect buttons locked, preConnect safe', async () => {
  const { sandbox, elements } = bleFixture();
  assert.equal(run(sandbox, 'applyWebBluetoothSupport()'), false);
  const section = elements.get('deviceConnection');
  const notice = section.children[0];
  assert.ok(notice, 'notice is inserted in front of the device connection panel');
  assert.equal(notice.id, 'bleUnsupportedNotice');
  assert.equal(notice.class_name ?? notice.className, 'ble-unsupported-notice');
  assert.match(notice.children[0].textContent, /iOS \/ iPadOS/);
  assert.equal(notice.attributes.role, 'status');
  assert.equal(elements.get('connectbutton').disabled, true);
  assert.equal(elements.get('reconnectbutton').disabled, true);
  assert.match(elements.get('connectbutton').title, /Chrome/);
  const result = await run(sandbox, 'preConnect()');
  assert.equal(result, false, 'preConnect guard returns false instead of throwing');
});

test('secure context with Web Bluetooth keeps the connect panel untouched', () => {
  const { sandbox, elements } = bleFixture({ bluetooth: {} });
  assert.equal(run(sandbox, 'applyWebBluetoothSupport()'), true);
  assert.equal(elements.get('connectbutton').disabled, false);
  assert.equal(elements.get('reconnectbutton').disabled, false);
  assert.equal(elements.get('deviceConnection').children.length, 0, 'no notice when supported');
});

test('insecure context also shows the Web Bluetooth notice', () => {
  const { sandbox, elements } = bleFixture({ bluetooth: {}, secure: false });
  assert.equal(run(sandbox, 'applyWebBluetoothSupport()'), false);
  assert.equal(elements.get('deviceConnection').children[0].id, 'bleUnsupportedNotice');
  assert.equal(elements.get('connectbutton').disabled, true);
});
