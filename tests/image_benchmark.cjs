// Optional: node tests/image_benchmark.cjs [baseline-commit] (Playwright + Chrome).
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const root = path.resolve(__dirname, '../html');

async function measure(browser, revision) {
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const file = path.resolve(root, '.' + decodeURIComponent(url.pathname));
    if (url.origin !== 'http://localhost' || !file.startsWith(root + path.sep) || !fs.existsSync(file))
      return route.abort();
    if (revision && /\.(html|js|css)$/.test(file)) {
      const body = execFileSync('git', ['show', revision + ':html' + url.pathname], { cwd: root, maxBuffer: 8e6 });
      return route.fulfill({ body, contentType: file.endsWith('.js') ? 'application/javascript' :
        file.endsWith('.css') ? 'text/css' : 'text/html; charset=utf-8' });
    }
    return route.fulfill({ path: file });
  });
  await page.goto('http://localhost/index.html#imageWorkspace');
  const results = await page.evaluate(async () => {
    const sample = (w, h, alpha = false) => {
      const image = new ImageData(w, h);
      let seed = 42;
      for (let i = 0; i < image.data.length; i++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        image.data[i] = !alpha && i % 4 === 3 ? 255 : seed >>> 24;
      }
      return image;
    };
    const median = (fn, repeat = 1) => {
      fn(); fn();
      const times = [];
      for (let i = 0; i < 7; i++) {
        const start = performance.now();
        for (let j = 0; j < repeat; j++) fn();
        times.push((performance.now() - start) / repeat);
      }
      return +times.sort((a,b) => a-b)[3].toFixed(3);
    };
    const results = {}, pixels = [];
    const hash = async image => pixels.push(Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', image.data))).join(','));
    for (const mode of ['blackWhiteColor', 'threeColor', 'fourColor', 'sixColor'])
      for (const algorithm of ['floydSteinberg','stucki','atkinson','jarvis','bayer','none'])
        for (const [w,h,alpha] of [[1,9,true],[113,77,false],[81,93,true]]) {
          const frame = w === 81 ? {x: 0,y: 10,width: 81,height: 73} : null;
          await hash(renderImageAdjustments(sample(w,h,alpha), { mode,algorithm,strength:alpha ? 0.7 : 1,contrast:1.2 }, frame));
        }
    for (const [w,h] of [[400,300],[800,480]]) {
      const image = sample(w,h);
      for (const mode of ['blackWhiteColor','threeColor']) {
        const render = () => renderImageAdjustments(image, {mode,algorithm:'floydSteinberg',strength:1,contrast:1.2});
        results[w + ' ' + mode] = median(render);
        await hash(render());
      }
      canvas.width = w; canvas.height = h;
      ctx.putImageData(image,0,0);
      paintManager.captureBaseImage();
      let n = 0;
      results[w + ' cache'] = median(() => {
        paintManager.imageAdjustments = {contrast: ++n % 10 / 10 + 1};
        paintManager.saveCanvasToLocalStorage();
      }, 10);
      const raw = localStorage.getItem('canvasState');
      if (JSON.parse(raw).imageAdjustments.contrast !== n % 10 / 10 + 1) throw Error('cache not saved');
      results[w + ' chars'] = raw.length;
    }
    return { results, pixels };
  });
  assert.deepEqual(errors, []);
  await page.close();
  console.log(revision || 'working tree', results.results);
  return results.pixels;
}

(async () => {
  const browser = await chromium.launch({channel:'chrome'});
  try {
    const ref = process.argv[2];
    const before = ref && await measure(browser, ref);
    const after = await measure(browser);
    if (before) {
      assert.deepEqual(after,before);
      console.log(after.length + ' pixel buffers match');
    }
  } finally { await browser.close(); }
})();
