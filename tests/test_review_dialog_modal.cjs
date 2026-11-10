'use strict';
// Regression tests for batch-2 accessibility: the device picker is now a native
// <dialog> with focus/scroll management, plus a no-showModal fallback for old
// DOM stubs. Only showDeviceSelectModal() and the modal markup/CSS are covered.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'html/js/main.js'), 'utf8');

function makeNode(extra = {}) {
  return {
    listeners: {},
    addEventListener(event, fn) { (this.listeners[event] ||= []).push(fn); },
    removeEventListener(event, fn) {
      const list = this.listeners[event];
      if (list) { const index = list.indexOf(fn); if (index >= 0) list.splice(index, 1); }
    },
    emit(event, payload = {}) { (this.listeners[event] || []).slice().forEach(fn => fn(payload)); },
    ...extra,
  };
}

function dialogFixture({ native = true } = {}) {
  const focusLog = [];
  const document = {
    readyState: 'test', hidden: false, activeElement: null,
    documentElement: { style: { overflow: '' } },
    body: { style: { overflow: '' } },
    querySelectorAll: () => [],
    contains: () => true,
    listeners: {},
    addEventListener(event, fn) { (this.listeners[event] ||= []).push(fn); },
    removeEventListener(event, fn) {
      const list = this.listeners[event];
      if (list) { const index = list.indexOf(fn); if (index >= 0) list.splice(index, 1); }
    },
    emit(event, payload = {}) { (this.listeners[event] || []).slice().forEach(fn => fn(payload)); },
    createElement(tag) {
      if (String(tag).toLowerCase() === 'button') {
        return makeNode({ tagName: 'BUTTON', type: '', className: '', textContent: '', innerText: '',
          disabled: false, style: {}, children: [],
          appendChild(child) { this.children.push(child); },
          focus() { focusLog.push(this); document.activeElement = this; } });
      }
      return makeNode({ tagName: 'DIV', className: '', innerText: '', children: [],
        appendChild(child) { this.children.push(child); } });
    },
  };
  const button = (extra = {}) => makeNode({
    tagName: 'BUTTON', type: '', className: '', textContent: '', innerText: '',
    disabled: false, style: {}, children: [],
    appendChild(child) { this.children.push(child); },
    focus() { focusLog.push(this); document.activeElement = this; },
    ...extra,
  });

  const dialog = makeNode({
    tagName: 'DIALOG', className: 'device-modal', open: false, style: {},
    showModalCalls: 0,
    setAttribute(name, value) { this[name] = value; if (name === 'open') this.open = true; },
    removeAttribute(name) { delete this[name]; },
    contains(element) { return !!this.focusables && this.focusables.includes(element); },
    querySelectorAll() { return this.focusables || []; },
    ...(native ? {
      showModal() { this.showModalCalls++; this.open = true; },
      close() {
        if (!this.open) return;
        this.open = false;
        this.emit('close', {});
      },
    } : {}),
  });
  const list = {
    children: [], _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(value) { this._html = value; if (!value) this.children.length = 0; },
    appendChild(child) { this.children.push(child); },
    querySelector() { return this.children.find(child => child.className === 'device-modal-item') || null; },
  };
  const hint = { innerText: '' };
  const refreshBtn = button({ innerText: '刷新扫描' });
  const cancelBtn = button({ innerText: '取消' });
  const connectBtn = button({ id: 'connectbutton', innerText: '连接设备' });

  document.getElementById = id => ({
    deviceSelectModal: dialog, deviceModalList: list, deviceModalHint: hint,
    deviceModalRefresh: refreshBtn, deviceModalCancel: cancelBtn, connectbutton: connectBtn,
  })[id] || null;

  const context = vm.createContext({
    console, Uint8Array, DataView, TextDecoder, URL, URLSearchParams,
    setTimeout, clearTimeout, Date, Promise, window: {}, document,
  });
  vm.runInContext(MAIN, context);
  const show = vm.runInContext('showDeviceSelectModal', context);
  const open = candidates => { document.activeElement = connectBtn; return show(candidates, null); };
  return { context, document, dialog, list, hint, refreshBtn, cancelBtn, connectBtn, focusLog, show, open };
}

const candidates = () => [
  { name: 'NRF_EPD_ABCD', rssi: -42 },
  { name: 'NRF_EPD_LONG_NAME_FOR_WRAP_1234567890', rssi: -70 },
];

test('native dialog: showModal, first-candidate focus, page scroll lock', async () => {
  const f = dialogFixture();
  const promise = f.open(candidates());
  assert.equal(f.dialog.showModalCalls, 1);
  assert.equal(f.dialog.open, true);
  assert.equal(f.list.children.length, 2);
  assert.equal(f.document.activeElement, f.list.children[0], 'focus goes to the first candidate');
  assert.equal(f.document.documentElement.style.overflow, 'hidden');
  assert.equal(f.document.body.style.overflow, 'hidden');
  // Tab focus is wrapped explicitly so Chromium's one-step <body> hand-off
  // after the last control can never leave the dialog.
  f.dialog.focusables = [...f.list.children, f.refreshBtn, f.cancelBtn];
  f.document.activeElement = f.cancelBtn;
  const prevented = [];
  f.document.emit('keydown', { key: 'Tab', shiftKey: false, preventDefault: () => prevented.push(true) });
  assert.equal(prevented.length, 1, 'Tab at the last control is intercepted');
  assert.equal(f.document.activeElement, f.list.children[0], 'wraps to the first candidate');
  // Select the first candidate -> single resolve, dialog closes, focus/scroll restored.
  f.list.children[0].emit('click', { target: f.list.children[0] });
  const result = await promise;
  assert.equal(result.selected.name, 'NRF_EPD_ABCD');
  assert.equal(f.dialog.open, false);
  assert.equal(f.document.documentElement.style.overflow, '');
  assert.equal(f.document.body.style.overflow, '');
  assert.equal(f.document.activeElement, f.connectBtn, 'focus returns to the trigger');
});

test('native dialog: Esc/cancel closes with null and restores focus', async () => {
  const f = dialogFixture();
  const promise = f.open(candidates());
  const prevented = [];
  f.dialog.emit('cancel', { preventDefault: () => prevented.push(true) });
  assert.equal(prevented.length, 1, 'cancel default is intercepted to keep one resolve path');
  const result = await promise;
  assert.equal(result.selected, null);
  assert.equal(f.dialog.open, false);
  assert.equal(f.document.activeElement, f.connectBtn);
  assert.equal(f.document.body.style.overflow, '');
});

test('native dialog: backdrop click closes with null', async () => {
  const f = dialogFixture();
  const promise = f.open(candidates());
  f.dialog.emit('click', { target: f.dialog });
  assert.equal((await promise).selected, null);
  assert.equal(f.dialog.open, false);
  assert.equal(f.document.activeElement, f.connectBtn);
});

test('native dialog: empty candidate list focuses 取消, which resolves null', async () => {
  const f = dialogFixture();
  const promise = f.open([]);
  assert.equal(f.document.activeElement, f.cancelBtn);
  f.cancelBtn.emit('click', { target: f.cancelBtn });
  assert.equal((await promise).selected, null);
  assert.equal(f.dialog.open, false);
});

test('fallback without showModal: display overlay, Esc close, focus restore, Tab wrap', async () => {
  const f = dialogFixture({ native: false });
  const promise = f.open(candidates());
  assert.equal(f.dialog.style.display, 'flex');
  assert.equal(f.dialog.open, true, 'fallback marks the element open for CSS');
  assert.equal(f.list.children.length, 2);
  assert.equal(f.document.body.style.overflow, 'hidden');
  // Manual Tab trap wraps from the last focusable back to the first.
  f.dialog.focusables = [...f.list.children, f.refreshBtn, f.cancelBtn];
  f.document.activeElement = f.cancelBtn;
  const prevented = [];
  f.document.emit('keydown', { key: 'Tab', shiftKey: false, preventDefault: () => prevented.push(true) });
  assert.equal(prevented.length, 1);
  assert.equal(f.document.activeElement, f.list.children[0]);
  // Escape resolves null and restores the fallback overlay state.
  f.document.emit('keydown', { key: 'Escape', shiftKey: false, preventDefault: () => {} });
  assert.equal((await promise).selected, null);
  assert.equal(f.dialog.style.display, 'none');
  assert.equal(f.dialog.open, undefined);
  assert.equal(f.document.body.style.overflow, '');
  assert.equal(f.document.activeElement, f.connectBtn);
});

test('legacy plain-DOM stub without showModal/createElement never throws', () => {
  const elements = new Map();
  const document = {
    body: {}, querySelectorAll: () => [],
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { value: '', style: {}, childNodes: [],
        classList: { toggle() {}, remove() {} } });
      return elements.get(id);
    },
  };
  const context = vm.createContext({
    console: { log() {}, error() {} }, Uint8Array, DataView, TextDecoder,
    URL, URLSearchParams, setTimeout, clearTimeout, Date, Promise, window: {}, document,
  });
  vm.runInContext(MAIN, context);
  const show = vm.runInContext('showDeviceSelectModal', context);
  let promise;
  assert.doesNotThrow(() => { promise = show([{ name: 'NRF_EPD_X', rssi: -50 }], null); });
  assert.ok(promise instanceof Promise);
  assert.equal(elements.get('deviceSelectModal').style.display, 'flex');
  assert.match(elements.get('deviceModalHint').innerText, /检测到 1 个/);
});
