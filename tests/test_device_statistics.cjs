'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { DatabaseSync } = require('node:sqlite');
const origin = 'https://ycd12.github.io';
const endpoint = 'https://stats.example.org/';
const device = 'a'.repeat(64);
const visitor = 'e2790f59-a329-446e-958b-c66ef2838ce1';

function database(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const schema = fs.readFileSync('statistics/schema.sql', 'utf8');
  sqlite.exec(schema);
  return {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        run() { return { results: statement.all(...args).map(row => ({ ...row })) }; }
      };
    },
    batch(queries) { return queries.map(query => query.run()); }
  };
}

test('daily browser visitors deduplicate across pages, DFU has its own subset and days roll at UTC+8', async t => {
  const { default: worker, record, beijingDay } = await import('../statistics/worker.mjs');
  const db = database(t);
  const midnight = Date.parse('2026-11-01T16:00:00Z');
  const day = beijingDay(midnight - 1);
  assert.equal(day, '2026-11-01');
  assert.equal(beijingDay(midnight), '2026-11-02');
  const visit = { type: 'visit', visitor, page: 'home' };
  const dfu = { ...visit, page: 'dfu' };
  assert.equal((await record(db, visit, day)).today, 1);
  assert.equal((await record(db, dfu, day)).today, 1);
  assert.equal((await record(db, visit, day)).today, 1);
  assert.equal((await record(db, { ...visit, visitor: crypto.randomUUID() }, day)).today, 2);
  assert.equal((await record(db, dfu, day)).today, 1);
  assert.equal((await record(db, visit, beijingDay(midnight))).today, 1);
  await worker.scheduled({ scheduledTime: midnight }, { DB: db });
  assert.equal((await record(db, { type: 'read', page: 'home' }, day)).today, 0);
});

test('device totals count names once, keep latest identity and separate attempts from successful updates', async t => {
  const { record } = await import('../statistics/worker.mjs');
  const db = database(t);
  const day = '2026-11-01';
  const connect = { type: 'connect', page: 'home', device, version: 32, profile: 'unknown' };
  await record(db, connect, day);
  const outcome = { page: 'dfu', type: 'transfer', device, success: false, debug: true };
  assert.equal((await record(db, outcome, day)).upgraded, 0);
  outcome.success = true;
  await record(db, outcome, day);
  await record(db, outcome, day);
  const result = await record(db, { ...outcome, device: undefined }, day);
  assert.equal(result.upgraded, 1);
  assert.equal(result.todayUpgraded, 1);
  assert.equal(result.details.successes, 3);
  assert.equal(result.details.attempts, 4);
  const updated = await record(db, { ...connect, profile: 'full', version: 33, debug: true }, day);
  assert.equal(updated.connected, 1);
  assert.deepEqual(updated.details.versions, { '0x21': 1 });
  assert.deepEqual(updated.details.profiles, { full: 1 });
  const next = await record(db, { type: 'read', page: 'dfu' }, '2026-11-02');
  assert.deepEqual(next, { upgraded: 1, todayUpgraded: 0, today: 0 });
});

test('public API rejects unrelated origins, raw names and invalid data', async t => {
  const { default: worker } = await import('../statistics/worker.mjs');
  const DB = database(t);
  let allowed = true;
  const call = (data, source = origin) => worker.fetch(new Request(endpoint, {
    method: 'POST', headers: { Origin: source, 'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(JSON.stringify(data))) }, body: JSON.stringify(data)
  }), { DB, LIMIT: { limit: () => ({ success: allowed }) } });
  const valid = { type: 'connect', page: 'home', profile: 'full', version: 33, device };
  assert.equal((await call(valid, 'https://example.org')).status, 403);
  for (const event of [{ ...valid, device: 'NRF_EPD_3AA9' }, { ...valid, profile: 'invalid' },
    { ...valid, version: -1 }, { ...valid, type: 'transfer', success: true }, { type: 'visit', page: 'dfu', visitor: 'bad' }]) {
    assert.equal((await call(event)).status, 400);
  }
  assert.deepEqual(await (await call(valid)).json(), { today: 0, connected: 1 });
  allowed = false;
  assert.equal((await call(valid)).status, 429);
});

test('deployment probe and browser preflight work without a Content-Length header', async t => {
  const { default: worker } = await import('../statistics/worker.mjs');
  const env = { DB: database(t), LIMIT: { limit: () => ({ success: true }) } };
  const headers = { Origin: origin, 'Content-Type': 'application/json; charset=utf-8' };
  const post = body => worker.fetch(new Request(endpoint, { method: 'POST', headers, body }), env);
  const preflight = await worker.fetch(new Request(endpoint, { method: 'OPTIONS', headers }), env);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), origin);
  assert.equal((await post('x'.repeat(1025))).status, 413);
  assert.equal((await post('bad json')).status, 400);
  assert.deepEqual(await (await post('{"type":"read","page":"home"}')).json(), { connected: 0, today: 0 });
});

test('web client sends only scoped digests and daily random ID, respects opt-out, offline and unconfigured sites', async () => {
  const source = fs.readFileSync('html/js/site_statistics.js', 'utf8');
  const requests = [], saved = new Map();
  function load(url, page = 'home', online = true) {
    const elements = {};
    const panel = { dataset: { page }, querySelector(key) { return elements[key] ||= {}; } };
    const location = new URL(origin + '/nRF_EPD/html/');
    const listeners = {};
    const window = { location, navigator: { onLine: online }, requestIdleCallback(fn) { fn(); },
      addEventListener(key, fn) { listeners[key] = fn; } };
    const context = { window, location, crypto, URLSearchParams, AbortSignal, TextEncoder,
      document: { getElementById: () => panel, querySelector: () => null, readyState: 'complete', createElement: () => ({}), body: { appendChild() {} } },
      localStorage: { getItem: k => saved.get(k), setItem: (k, v) => saved.set(k, v) },
      async fetch(address, options) {
        assert.equal(address, endpoint);
        requests.push(JSON.parse(options.body));
        return Response.json({ today: 2, connected: 1 });
      }
    };
    vm.runInNewContext(source.replace(/const endpoint = '[^']*';/, "const endpoint = '" + url + "';"), context);
    return { stats: window.SiteStats, toggle: elements.input, listeners };
  }
  assert.equal(load('').stats, undefined);
  load(endpoint, 'home', false).stats.connected('NRF_EPD_3AA9', 33, 0);
  assert.equal(requests.length, 0);
  const home = load(endpoint);
  const dfu = load(endpoint, 'dfu');
  assert.ok(requests[0].visitor);
  assert.equal(requests[0].visitor, requests[1].visitor);
  home.stats.connected('NRF_EPD_3AA9', 33, 0);
  dfu.stats.transfer('nrf_epd_3aa9', true);
  dfu.stats.transfer('DfuTarg', true);
  const deadline = Date.now() + 2500;
  while (requests.length < 5 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  const connect = requests.find(e => e.type === 'connect');
  assert.match(connect.device, /^[a-f0-9]{64}$/);
  assert.equal(connect.profile, 'full');
  assert.equal(requests.filter(e => e.device === connect.device).length, 2);
  assert.equal(requests.filter(e => e.type === 'transfer' && !e.device).length, 1);
  assert.doesNotMatch(JSON.stringify(requests), /NRF_EPD|DfuTarg/i);
  home.toggle.checked = false;
  home.toggle.onchange();
  dfu.listeners.storage({ key: 'nrf_epd.stats.off', newValue: '1' });
  assert.equal(dfu.toggle.checked, false);
  dfu.stats.transfer(null, false);
  load(endpoint);
  assert.equal(requests.length, 5);
});
