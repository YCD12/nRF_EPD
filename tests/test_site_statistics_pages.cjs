'use strict';
// Static guards for the visitor counter on the two web pages:
// - console footer keeps the site-wide totals (busuanzi site_pv / site_uv) and
//   passes WCAG AA after dropping the extra opacity;
// - the upgrade page keeps its own counter (busuanzi page_pv, labelled 升级次数)
//   so upgrades are counted independently from the console's site totals.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const INDEX = read('html/index.html');
const DFU = read('html/dfu.html');
const STATS = read('html/js/site_statistics.js');

test('console footer shows site totals without the low-contrast opacity', () => {
  const tag = INDEX.match(/<div\b[^>]*id="busuanzi_container_site_pv"[^>]*>/)?.[0];
  assert.ok(tag, 'index.html needs the site statistics container');
  assert.equal(/opacity/i.test(tag), false, 'opacity: 0.8 blends to 3.37:1, below the 4.5:1 AA threshold');
  assert.match(INDEX, /<script defer src="js\/site_statistics\.js\?v=[0-9a-z]+"><\/script>/);
  assert.match(INDEX, /id="busuanzi_value_site_pv"/);
  assert.match(INDEX, /id="busuanzi_value_site_uv"/);
  // The footer keeps the host-wide busuanzi counters, not the page counter.
  assert.equal(INDEX.includes('busuanzi_container_page_pv'), false);
});

test('upgrade page counts upgrades independently with busuanzi page_pv', () => {
  const scripts = [...DFU.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map(m => m[1]);
  assert.equal(scripts.filter(src => src.startsWith('js/site_statistics.js')).length, 1);
  assert.match(DFU, /<script defer src="js\/site_statistics\.js\?v=[0-9a-z]+"><\/script>/);
  assert.ok(DFU.includes('id="busuanzi_container_page_pv"'), 'dfu.html needs a page_pv container');
  assert.ok(DFU.includes('id="busuanzi_value_page_pv"'), 'dfu.html needs a page_pv value span');
  assert.match(DFU, /升级次数/);
  // Independent counter: no site-wide totals on the upgrade page.
  for (const id of ['site_pv', 'site_uv']) {
    assert.equal(DFU.includes(`busuanzi_container_${id}`), false, `dfu.html must not show ${id}`);
    assert.equal(DFU.includes(`busuanzi_value_${id}`), false, `dfu.html must not show ${id}`);
  }
});

test('upgrade counter lives outside the disabled workbench and is declared once', () => {
  assert.equal((DFU.match(/id="busuanzi_container_page_pv"/g) || []).length, 1);
  const start = DFU.indexOf('id="dfuDisabledWorkbench"');
  assert.ok(start > 0, 'retired upgrade workbench markup missing');
  const end = DFU.indexOf('</main>', start);
  assert.ok(end > start, 'retired upgrade workbench closing tag missing');
  assert.equal(/busuanzi_/.test(DFU.slice(start, end)), false,
    'statistics markup must stay outside the hidden workbench');
  const footer = DFU.indexOf('<footer class="footer">', end);
  assert.ok(footer > end, 'statistics footer must follow the disabled workbench');
  assert.ok(DFU.indexOf('id="busuanzi_container_page_pv"', footer) > footer);
});

test('statistics loader does not pretend to hide the page URL', () => {
  assert.equal(/referrerPolicy/.test(STATS), false,
    'busuanzi reads its own JSONP Referer; a loader-level no-referrer is ineffective and must not be claimed');
  assert.ok(STATS.includes('saveData'), 'saveData connections must be skipped');
  assert.ok(/onLine/.test(STATS), 'offline pages must be skipped');
});
