const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

class Pixels {
  constructor(data, width, height) {
    if (typeof data === 'number') { this.width = data; this.height = width; this.data = new Uint8ClampedArray(data * width * 4); }
    else { this.data = data; this.width = width; this.height = height; }
  }
}
const clone = image => new Pixels(new Uint8ClampedArray(image.data), image.width, image.height);
function picture(width = 32, height = 8) {
  const image = new Pixels(width, height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const at = (y * width + x) * 4, shade = Math.round(x * 255 / (width - 1));
    image.data.set([shade, shade, shade, 255], at);
  }
  return image;
}
function fixture() {
  const nodes = new Map(), storage = new Map(), frames = new Map(), images = [], cached = new Map();
  let frameId = 0, crop = false, cropFinishes = 0;
  const classes = () => ({ contains: () => crop, add() {}, remove() {}, toggle() {} });
  function node() {
    return { value: '', files: [], style: {}, classList: classes(), listeners: {},
      addEventListener(name, callback) { (this.listeners[name] ||= []).push(callback); },
      dispatch(name) { (this.listeners[name] || []).forEach(callback => callback({ target: this })); },
      appendChild() {}, replaceChildren() {}, setAttribute() {} };
  }
  function makeCanvas() {
    const canvas = { ...node(), width: 32, height: 8, parentNode: node() };
    canvas.getBoundingClientRect = () => ({left:0,top:0,width:canvas.width,height:canvas.height});
    const ensure = () => {
      if (!canvas.pixels || canvas.pixels.width !== canvas.width || canvas.pixels.height !== canvas.height)
        canvas.pixels = new Pixels(canvas.width, canvas.height);
    };
    const ctx = { save() {}, restore() {}, setTransform() {}, translate() {}, rotate() {}, scale() {}, transform() {},
      clearRect() {}, strokeRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, arc() {}, fill() {}, fillText() {},
      fillRect() { ensure(); canvas.pixels.data.fill(255); },
      getImageData() { ensure(); return clone(canvas.pixels); }, putImageData(image) { canvas.pixels = clone(image); },
      drawImage(source) {
        ensure(); const pixels = source.pixels;
        if (!pixels) return;
        for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
          const at = (Math.floor(y * pixels.height / canvas.height) * pixels.width + Math.floor(x * pixels.width / canvas.width)) * 4;
          canvas.pixels.data.set(pixels.data.subarray(at, at + 4), (y * canvas.width + x) * 4);
        }
      }, measureText: text => ({ width: String(text).length * 8 }) };
    canvas.getContext = () => ctx;
    canvas.toDataURL = () => { ensure(); const url = 'data:canvas-' + cached.size; cached.set(url, clone(canvas.pixels)); return url; };
    return canvas;
  }
  const document = { readyState: 'test', visibilityState: 'visible', listeners: {}, body: node(),
    getElementById(id) { if (!nodes.has(id)) nodes.set(id, node()); return nodes.get(id); },
    createElement: tag => tag === 'canvas' ? makeCanvas() : node(), querySelectorAll: () => [],
    addEventListener(name, callback) { this.listeners[name] = callback; }, querySelector: () => null };
  for (const [id, value] of Object.entries({ ditherAlg: 'floydSteinberg', ditherStrength: '1', ditherContrast: '1.2',
    ditherMode: 'blackWhiteColor', canvasSize: '1.54_152_152' })) document.getElementById(id).value = value;
  document.getElementById('epddriver').options = [{ getAttribute: () => null }];
  document.getElementById('epddriver').selectedIndex = 0;
  const canvas = makeCanvas(), ctx = canvas.getContext('2d');
  const sandbox = vm.createContext({ console, ImageData: Pixels, Uint8ClampedArray, Uint8Array, Float32Array, TextDecoder,
    URLSearchParams, URL: { createObjectURL: () => 'blob:test', revokeObjectURL() {} }, Date, setTimeout, clearTimeout,
    cancelAnimationFrame: id => frames.delete(id), requestAnimationFrame: callback => { frames.set(++frameId, callback); return frameId; },
    window: { location: { search: '' } }, document,
    Image: class { constructor() { images.push(this); } },
    localStorage: { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    testCanvas: canvas, testContext: ctx, cropState: () => crop, finishCrop: callback => { cropFinishes++; callback(); } });
  for (const file of ['main', 'dithering', 'paint'])
    vm.runInContext(fs.readFileSync(`html/js/${file}.js`, 'utf8'), sandbox);
  const run = code => vm.runInContext(code, sandbox);
  run('canvas = testCanvas; ctx = testContext; paintManager = new PaintManager(canvas, ctx); cropManager = {isCropMode: cropState, finishCrop}; addLog = () => {}; showToast = () => {};');
  const paint = run('paintManager');
  paint.drawSchedule = () => {}; paint.updateSelectionOverlay = () => {}; paint.renderTodoList = () => {};
  paint.syncUI = () => {};
  run('initEventHandlers()');
  const input = (id, value, event) => { const control = document.getElementById(id); control.value = String(value); if (event) control.dispatch(event); };
  return { sandbox, run, paint, canvas, ctx, document, input, nodes, storage, images, cached, frames,
    setCrop: value => { crop = value; }, cropFinishes: () => cropFinishes,
    selectPhoto(name, width = 32, height = 8) {
      const picker = document.getElementById('imageFile');
      picker.value = name;
      picker.files = [{ name }];
      run('updateImage()');
      return Object.assign(images.at(-1), { width, height, pixels: picture(32, 8) });
    },
    renderFrames() { for (const [id, callback] of frames) { frames.delete(id); callback(); } },
    load(image = picture()) { ctx.putImageData(image); paint.captureBaseImage(); run('convertDithering()'); } };
}

test('presets preserve original pixels and panel mode, support undo and defer during crop', () => {
  const f = fixture();
  f.input('ditherMode', 'threeColor');
  f.load();
  const original = clone(f.paint.baseImageData);
  const before = clone(f.paint.processedBaseImageData);
  const count = f.paint.historyStack.length;
  f.run("applyImagePreset('photo')");
  assert.equal(f.paint.historyStack.length, count);
  f.run("applyImagePreset('comic')");
  assert.equal(f.paint.imageAdjustments.mode, 'threeColor');
  assert.equal(f.paint.imageAdjustments.algorithm, 'atkinson');
  assert.deepEqual(f.paint.baseImageData.data, original.data);
  f.paint.undo();
  assert.deepEqual(f.paint.processedBaseImageData.data, before.data);
  f.setCrop(true);
  f.run("applyImagePreset('qr')");
  assert.equal(f.cropFinishes(), 0);
  assert.equal(f.paint.imageAdjustments.algorithm, 'floydSteinberg');
  assert.equal(f.nodes.get('ditherAlg').value, 'none');
  assert.equal(f.nodes.get('ditherMode').value, 'threeColor');
});

test('contrast and every dither algorithm change the original gradient without modifying it', () => {
  const f = fixture(), original = picture(), before = clone(original);
  const render = (algorithm, strength, contrast) => f.sandbox.renderImageAdjustments(original,
    { algorithm, strength, contrast, mode: 'blackWhiteColor' });
  for (const algorithm of ['floydSteinberg', 'atkinson', 'stucki', 'jarvis', 'bayer']) {
    assert.notDeepEqual(render(algorithm, 0, 1).data, render(algorithm, 1, 1).data, algorithm);
    assert.notDeepEqual(render(algorithm, 1, 0.5).data, render(algorithm, 1, 2).data, algorithm);
  }
  assert.notDeepEqual(render('none', 0, 0.5).data, render('none', 0, 2).data);
  assert.deepEqual(original.data, before.data);
});

test('small Floyd-Steinberg errors retain fractional precision instead of disappearing', () => {
  const f = fixture(), image = new Pixels(8, 1);
  for (let x = 0; x < 8; x++) image.data.set([145, 145, 145, 255], x * 4);
  const result = f.sandbox.ditherImage(image, 'floydSteinberg', 0.1, 'blackWhiteColor');
  assert.deepEqual(Array.from(result.data).filter((_, index) => index % 4 === 0), [255,255,0,255,255,0,255,255]);
});

test('black-white classification never uses chromatic palette entries, and transparency has a white backing', () => {
  const f = fixture();
  assert.equal(f.sandbox.findClosestColor(0, 255, 0, 'blackWhiteColor').r, 255);
  assert.equal(f.sandbox.findClosestColor(255, 0, 0, 'blackWhiteColor').r, 0);
  const transparent = new Pixels(Uint8ClampedArray.of(0,0,0,0), 1, 1);
  const rendered = f.sandbox.renderImageAdjustments(transparent, { algorithm: 'none', contrast: 1, strength: 0, mode: 'blackWhiteColor' });
  assert.deepEqual(Array.from(rendered.data), [255,255,255,255]);
});

test('preview pixels round-trip the exported palette bytes for every mode and algorithm, including odd widths', () => {
  const f = fixture(), original = new Pixels(3, 2);
  [[0,0,0], [255,255,255], [255,0,0], [255,255,0], [0,0,255], [41,204,20]].forEach((color, index) => original.data.set([...color,255], index * 4));
  for (const mode of ['blackWhiteColor', 'threeColor', 'fourColor', 'sixColor'])
    for (const algorithm of ['none', 'floydSteinberg', 'atkinson', 'stucki', 'jarvis', 'bayer']) {
      const preview = f.sandbox.renderImageAdjustments(original, { mode, algorithm, strength: 1, contrast: 1 });
      const packed = f.sandbox.processImageData(preview, mode);
      const decoded = f.sandbox.decodeProcessedData(packed, original.width, original.height, mode);
      assert.deepEqual(decoded.data, preview.data, `${mode}/${algorithm}`);
    }
});

test('partial row bytes remain white and red pixels never activate both planes', () => {
  const f = fixture(), image = new Pixels(3, 2);
  image.data.fill(255); image.data.set([200,0,0,255], 0); image.data.set([0,0,0,255], 4);
  const bytes = f.sandbox.processImageData(image, 'threeColor');
  assert.deepEqual(Array.from(bytes), [0xbf,0xff,0x7f,0xff]);
  const bw = f.sandbox.processImageData(image, 'blackWhiteColor');
  assert.equal(bw[0] & 0x1f, 0x1f); assert.equal(bw[1], 0xff);
});

test('repeated adjustments and changing color mode preserve the source and exactly restore prior effects', () => {
  const f = fixture(); f.load();
  const raw = clone(f.paint.baseImageData), preview = clone(f.paint.processedBaseImageData);
  f.input('ditherContrast', 0.5); f.run('applyDither()');
  assert.notDeepEqual(f.paint.processedBaseImageData.data, preview.data);
  f.input('ditherStrength', 0); f.run('applyDither()');
  f.input('ditherStrength', 1); f.input('ditherContrast', 1.2); f.run('applyDither()');
  assert.deepEqual(f.paint.baseImageData.data, raw.data); assert.deepEqual(f.paint.processedBaseImageData.data, preview.data);
  const red = new Pixels(2,1); red.data.set([255,0,0,255,255,255,255,255]);
  f.canvas.width = 2; f.canvas.height = 1; f.ctx.putImageData(red); f.paint.captureBaseImage();
  for (const mode of ['threeColor','blackWhiteColor','threeColor']) { f.input('ditherMode', mode); f.run('applyDither()'); }
  assert.equal(f.paint.processedBaseImageData.data[0], 255); assert.equal(f.paint.processedBaseImageData.data[1], 0);
});

test('slider input is batched, one gesture is undoable and redo restores settings plus source', () => {
  const f = fixture(); f.load(); const original = clone(f.paint.baseImageData), initial = clone(f.paint.processedBaseImageData);
  const count = f.paint.historyStack.length;
  for (const contrast of [0.5,0.6,0.7]) f.input('ditherContrast', contrast, 'input');
  assert.equal(f.frames.size, 1); f.renderFrames(); assert.equal(f.paint.historyStack.length, count);
  const adjusted = clone(f.paint.processedBaseImageData);
  f.nodes.get('ditherContrast').dispatch('change'); assert.equal(f.paint.historyStack.length, count + 1);
  f.paint.undo(); assert.equal(Number(f.nodes.get('ditherContrast').value), 1.2); assert.deepEqual(f.paint.processedBaseImageData.data, initial.data);
  f.paint.redo(); assert.equal(Number(f.nodes.get('ditherContrast').value), 0.7); assert.deepEqual(f.paint.processedBaseImageData.data, adjusted.data);
  assert.deepEqual(f.paint.baseImageData.data, original.data);
});

test('undo flushes an unfinished slider gesture and export uses its latest settings', () => {
  const f = fixture(); f.load(); const before = clone(f.paint.processedBaseImageData);
  f.input('ditherContrast', 0.5, 'input'); f.paint.undo();
  assert.equal(f.frames.size, 0); assert.deepEqual(f.paint.processedBaseImageData.data, before.data);
  f.input('ditherContrast', 2, 'input'); f.run('prepareCanvasExport()');
  assert.equal(f.frames.size, 0); assert.equal(f.paint.imageAdjustments.contrast, 2);
});

test('cache stores the original image and parameters, and reload derives the same editable preview', async () => {
  const f = fixture(); f.load(); f.input('ditherContrast', 0.5); f.run('applyDither()');
  const raw = clone(f.paint.baseImageData), preview = clone(f.paint.processedBaseImageData);
  const cache = JSON.parse(f.storage.get('canvasState'));
  assert.deepEqual(f.cached.get(cache.baseDataUrl).data, raw.data); assert.equal(cache.imageAdjustments.contrast, 0.5);
  f.paint.resetBaseImage(); const pending = f.paint.loadCanvasFromLocalStorage();
  const image = f.images.at(-1); image.pixels = f.cached.get(cache.baseDataUrl); image.onload();
  assert.equal(await pending, true); assert.deepEqual(f.paint.baseImageData.data, raw.data);
  assert.deepEqual(f.paint.processedBaseImageData.data, preview.data);
});

test('a new brush stroke commits the pending adjustment as a separate undo step', () => {
  const f = fixture(); f.load(); f.input('ditherContrast',0.5,'input');
  f.paint.currentTool = 'brush'; f.paint.startPaint({clientX:2,clientY:2,button:0}); f.paint.endPaint();
  assert.equal(f.frames.size,0); assert.equal(f.paint.lineSegments.length,1);
  f.paint.undo(); assert.equal(f.paint.lineSegments.length,0); assert.equal(f.paint.imageAdjustments.contrast,0.5);
  f.paint.undo(); assert.equal(f.paint.imageAdjustments.contrast,1.2);
});

test('parameter changes keep crop mode open until completion and no-dither disables strength', () => {
  const f = fixture(); f.load(); f.setCrop(true);
  f.input('ditherContrast', 0.5, 'input'); f.run('applyDither()');
  assert.equal(f.cropFinishes(), 0); assert.equal(f.frames.size, 0);
  f.input('ditherAlg', 'none'); f.run('applyDither()'); assert.equal(f.nodes.get('ditherStrength').disabled, true);
  f.run('applyDither(true)'); assert.equal(f.cropFinishes(), 1);
});

test('only the most recent image decode can unlock sending and both export paths', async () => {
  const f = fixture();
  f.run('gattServer = { connected: true }');
  f.selectPhoto('first.png').onload();
  const stale = f.selectPhoto('second.png');
  const latest = f.selectPhoto('third.png');
  stale.onload();
  const actions = ['sendimgbutton', 'downloadPreviewButton', 'downloadDataArrayButton'];
  for (const id of actions) assert.equal(f.nodes.get(id).disabled, true, id);
  assert.equal(f.run('prepareCanvasExport()'), false);
  f.run('panelImageData = () => { throw new Error("packed a stale frame"); }');
  await f.run('sendImageOperation({})');
  f.run('downloadDataArray()');
  latest.onload();
  assert.equal(f.paint.photo.source, latest);
  for (const id of actions) assert.equal(f.nodes.get(id).disabled, false, id);
  assert.equal(f.run('prepareCanvasExport()'), true);
  const pending = f.selectPhoto('late.png');
  f.run('gattServer.connected = false');
  f.paint.undo();
  pending.onload();
  assert.equal(f.nodes.get('sendimgbutton').disabled, true);
  assert.equal(f.nodes.get('downloadPreviewButton').disabled, false);
  assert.equal(f.nodes.get('imageFile').value, '');
  assert.notEqual(f.paint.photo.source, pending);
});

test('cache restore and an incoming file can finish in either order, even on decode failure', async () => {
  for (const cacheFirst of [true, false]) for (const success of [true, false]) {
    const f = fixture();
    f.load();
    const data = JSON.parse(f.storage.get('canvasState'));
    f.paint.resetBaseImage();
    const restoring = f.paint.loadCanvasFromLocalStorage();
    const cached = f.images.at(-1);
    cached.pixels = f.cached.get(data.baseDataUrl);
    const incoming = f.selectPhoto('incoming.jpg', 8, 32);
    if (cacheFirst) {
      cached.onload();
      assert.equal(f.run('prepareCanvasExport()'), false);
    }
    if (success) incoming.onload();
    else incoming.onerror();
    if (!cacheFirst && !success) {
      assert.equal(f.nodes.get('downloadPreviewButton').disabled, true);
      assert.equal(f.run('prepareCanvasExport()'), false);
    }
    if (!cacheFirst) cached.onload();
    assert.equal(await restoring, cacheFirst || !success);
    assert.equal(f.run('prepareCanvasExport()'), true);
    if (success) assert.equal(f.paint.photo.source, incoming);
    else assert.deepEqual(f.paint.baseImageData.data, cached.pixels.data);
  }
});

test('canvas resize keeps the current source instead of rereading the selected file', () => {
  const f = fixture(); f.load(); f.document.getElementById('imageFile').files = [{ name: 'old.png' }];
  f.paint.textElements.push({ text: '标题', x: 16, y: 4, font: '12px Arial' });
  f.run('updateCanvasSize()'); assert.equal(f.images.length, 0);
  assert.equal(f.paint.baseImageData.width, 152); assert.equal(f.paint.baseImageData.height, 152);
  assert.equal(f.paint.textElements[0].x, 76); assert.equal(f.paint.textElements[0].y, 76);
});

test('landscape photos fit the portrait preview without stretching or losing the original crop', () => {
  const f = fixture();
  const photo = { source: { width: 800, height: 480 }, turns: 0 };
  const bounds = fit => {
    const { x, y, w, h } = f.sandbox.photoPlacement(photo, fit, 480, 800);
    return [x, y, w, h];
  };
  assert.deepEqual(bounds('contain'), [0, 256, 480, 288]);
  assert.deepEqual(bounds('stretch'), [0, 0, 480, 800]);
  assert.deepEqual(bounds('cover'), [-426, 0, 1333, 800]);
  photo.focusX = 1; photo.zoom = 1.5;
  assert.deepEqual(bounds('cover'), [-1520, -200, 2000, 1200]);
  assert.deepEqual(bounds('contain'), [0, 256, 480, 288]);
  photo.turns = 1;
  assert.deepEqual(bounds('contain'), [0, 0, 480, 800]);
});

test('contrast and dithering cannot put ink in white margins on either axis', () => {
  const f = fixture(), image = picture(16, 16);
  const settings = { mode: 'threeColor', algorithm: 'floydSteinberg', contrast: 0.5, strength: 2 };
  for (const frame of [{ x: 0, y: 4, width: 16, height: 8 }, { x: 4, y: 0, width: 8, height: 16 }]) {
    const output = f.sandbox.renderImageAdjustments(image, settings, frame);
    assert.ok(output.data.includes(0));
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      if (x >= frame.x && y >= frame.y && x < frame.x + frame.width && y < frame.y + frame.height) continue;
      const at = (y * 16 + x) * 4;
      assert.deepEqual(Array.from(output.data.subarray(at, at + 4)), [255, 255, 255, 255]);
    }
  }
});

test('ink on a landscape photo follows the picture through portrait placement and cropping', () => {
  const f = fixture();
  f.input('canvasSize', '7.5_800_480');
  f.input('ditherAlg', 'none');
  f.run('updateCanvasSize()');
  f.selectPhoto('landscape.png', 800, 480).onload();
  // Simulate an older draft without stroke anchors.
  const mark = { type: 'dot', x: 400, y: 80, size: 6, color: '#000000' };
  const line = { type: 'line', x1: 400, y1: 80, x2: 500, y2: 180, size: 6, color: '#000000' };
  f.paint.lineSegments.push(mark, line);
  f.input('screenOrientation', 3);
  f.run('updateScreenOrientation()');
  assert.deepEqual([mark.x, mark.y, mark.size], [240, 304, 6]);
  assert.deepEqual([line.x1, line.y1, line.x2, line.y2], [240, 304, 300, 364]);
  f.paint.currentTool = 'brush';
  f.paint.startPaint({ clientX: 20, clientY: 40, button: 0 });
  f.paint.endPaint();
  const margin = f.paint.lineSegments.at(-1);
  f.input('imageFit', 'cover');
  f.run('updateImageFit()');
  assert.ok(Math.abs(mark.y - 800 / 6) < 1e-6);
  assert.deepEqual([margin.x, margin.y], [20, 40]);
  f.input('imageFit', 'contain');
  f.run('updateImageFit()');
  f.input('screenOrientation', 0);
  f.run('updateScreenOrientation()');
  assert.ok(Math.abs(mark.x - 400) < 1e-6 && Math.abs(mark.y - 80) < 1e-6);
  assert.equal(margin.onPhoto, false);
});

test('a stroke beyond the crop edge returns after mirroring and switching back to contain', () => {
  const f = fixture();
  f.input('canvasSize', '4.2_400_300');
  f.input('screenOrientation', 3);
  f.input('ditherAlg', 'none');
  f.run('updateScreenOrientation()');
  f.selectPhoto('landscape.png', 400, 300).onload();
  f.paint.currentTool = 'brush';
  f.paint.startPaint({ clientX: 15, clientY: 200, button: 0 });
  f.paint.paint({ clientX: 135, clientY: 200 });
  f.paint.endPaint();
  f.input('imageFit', 'cover');
  f.run('updateImageFit()');
  assert.ok(f.paint.lineSegments[0].x < 0);
  f.run('mirrorCanvas()');
  assert.ok(f.paint.lineSegments[0].x > f.canvas.width);
  f.input('imageFit', 'contain');
  f.run('updateImageFit()');
  const [dot, line] = f.paint.lineSegments;
  assert.equal(dot.x, line.x1);
  assert.equal(Math.round(dot.x), 284);
  assert.equal(Math.round(line.x2), 164);
});

test('native portrait and square panels label the actual canvas shape in both orientations', () => {
  const f = fixture();
  const select = f.document.getElementById('screenOrientation');
  select.options = ['0', '3', '1', '2'].map(value => ({ value }));
  for (const [preset, native, turned] of [
    ['7.3E6', '竖屏', '横屏'], ['4.2_400_300', '横屏', '竖屏'], ['1.54_152_152', '方屏', '方屏']
  ]) {
    f.input('canvasSize', preset);
    f.run('updateCanvasSize()');
    assert.equal(select.options[0].textContent, native);
    assert.ok(f.nodes.get('orientationBadge').innerText.startsWith(native));
    f.input('screenOrientation', 3);
    f.run('updateScreenOrientation()');
    assert.equal(select.options[1].textContent, turned + '向左 ↶');
    assert.equal(select.options[2].textContent, turned + '向右 ↷');
    assert.ok(f.nodes.get('orientationBadge').innerText.startsWith(turned + '向左'));
    f.input('screenOrientation', 0);
    f.run('updateScreenOrientation()');
  }
});

test('switching panel orientation preserves edge-aligned text, font proportions and pen width', () => {
  const f = fixture();
  f.input('canvasSize', '4.2_400_300');
  f.run('updateCanvasSize()');
  const label = { text: '标题', x: 384, y: 20, font: '20px Arial', color: '#000000' };
  const line = { type: 'line', x1: 40, y1: 30, x2: 200, y2: 150, size: 6, color: '#000000' };
  f.paint.textElements.push(label);
  f.paint.lineSegments.push(line);
  for (const turn of [1, 0, 3, 2, 1, 0]) {
    f.input('screenOrientation', turn);
    f.run('updateScreenOrientation()');
    const bounds = f.paint.getTextBounds(label, label.text);
    assert.equal(bounds.maxX, f.canvas.width);
    assert.equal(bounds.maxX - bounds.minX, 16);
    assert.equal(bounds.minY, 0);
    assert.equal(bounds.maxY, 25);
    assert.equal(line.size, 6);
    assert.deepEqual([line.x2, line.y2], [f.canvas.width / 2, f.canvas.height / 2]);
  }
  assert.deepEqual([line.x1, line.y1, label.x, label.y], [40, 30, 384, 20]);
});

test('manual schedule position, scale and mirroring survive a change of panel orientation and undo', () => {
  const f = fixture(), { paint, run } = f;
  run(fs.readFileSync('html/js/paint_schedule.js', 'utf8'));
  f.input('canvasSize', '4.2_400_300');
  run('updateCanvasSize()');
  paint.buildScheduleGrid(5, 6);
  paint.calculateScheduleDimensions();
  paint.scheduleData[1][1] = '数学';
  Object.assign(paint, { scheduleStartX: 90, scheduleStartY: 45, scheduleCellWidth: 36, scheduleCellHeight: 24 });
  const layout = () => [paint.scheduleStartX, paint.scheduleStartY, paint.scheduleCellWidth, paint.scheduleCellHeight];
  paint.saveToHistory();
  f.input('screenOrientation', 1);
  run('updateScreenOrientation()');
  assert.deepEqual(layout(), [67.5, 60, 27, 32]);
  paint.undo();
  assert.deepEqual(layout(), [90, 45, 36, 24]);
  paint.redo();
  run('mirrorCanvas()');
  f.input('screenOrientation', 0);
  run('updateScreenOrientation()');
  assert.deepEqual(layout(), [310, 45, 36, 24]);
  assert.equal(paint.scheduleTransformMatrix.a, -1);
  assert.equal(paint.scheduleData[1][1], '数学');
});

test('a partially clipped title stays reachable when the panel becomes wider', () => {
  const f = fixture();
  f.input('canvasSize', '4.2_400_300');
  f.input('screenOrientation', 1);
  f.run('updateScreenOrientation()');
  const title = { text: 'W'.repeat(37), x: 60, y: 80, font: '20px Arial', color: '#000000' };
  f.paint.textElements.push(title);
  assert.ok(f.paint.getTextBounds(title, title.text).maxX > f.canvas.width);
  f.input('screenOrientation', 0);
  f.run('updateScreenOrientation()');
  const bounds = f.paint.getTextBounds(title, title.text);
  assert.ok(bounds.minX >= 0 && bounds.maxX <= f.canvas.width);
  assert.equal(bounds.textWidth, 296);
});

test('presets with equal pixel dimensions survive undo, reload and identical device reports', () => {
  const f = fixture();
  f.input('canvasSize', '3.97_800_480');
  f.run('updateCanvasSize()');
  f.input('canvasSize', '7.5_800_480');
  f.run('updateCanvasSize()');
  assert.equal(JSON.parse(f.storage.get('canvasState')).preset, '7.5_800_480');
  f.paint.undo();
  assert.equal(f.nodes.get('canvasSize').value, '3.97_800_480');
  const driver = f.document.getElementById('epddriver');
  driver.options = [{ getAttribute: name => name === 'data-size' ? '7.5_800_480' : 'blackWhiteColor' }];
  f.run('updateModeButtons = () => {}; updateDitcherOptions()');
  const step = f.paint.historyStep;
  f.run('updateDitcherOptions()');
  assert.equal(f.paint.historyStep, step);
  f.input('canvasSize', '3.97_800_480');
  assert.equal(f.paint.loadCanvasFromLocalStorage(), true);
  assert.equal(f.nodes.get('canvasSize').value, '7.5_800_480');
});

test('a device report during a slider gesture keeps the prior panel and color mode together on undo', () => {
  const f = fixture();
  f.input('canvasSize', '4.2_400_300');
  f.run('updateCanvasSize()');
  f.input('ditherContrast', 0.7, 'input');
  const driver = f.document.getElementById('epddriver');
  driver.options = [{ getAttribute: name => name === 'data-size' ? '7.5_800_480' : 'threeColor' }];
  f.run('updateModeButtons = () => {}; updateDitcherOptions()');
  f.paint.undo();
  assert.equal(f.nodes.get('canvasSize').value, '4.2_400_300');
  assert.equal(f.nodes.get('ditherMode').value, 'blackWhiteColor');
  assert.equal(f.paint.imageAdjustments.contrast, 0.7);
});

test('panel placement survives reconnect, photo rotation, undo and editable cache restore', async () => {
  const f = fixture(), { run, paint, canvas, document } = f;
  f.input('canvasSize', '4.2_400_300');
  f.input('ditherAlg', 'none');
  run('updateCanvasSize()');
  document.getElementById('imageFile').files = [{ name: 'landscape.png' }];
  run('updateImage()');
  const source = f.images.at(-1);
  Object.assign(source, { width: 40, height: 30, pixels: picture(40, 30) });
  source.onload();
  f.input('screenOrientation', 3); run('updateScreenOrientation()');
  assert.deepEqual([canvas.width, canvas.height], [300, 400]);
  assert.equal(paint.photoFrame.height, 225);
  f.input('imageFit', 'stretch'); run('updateImageFit()');
  assert.equal(paint.photoFrame.height, 400);
  paint.lineSegments.push({ type: 'dot', x: 50, y: 60, color: '#000000', size: 2 });
  paint.saveToHistory();
  run('rotateCanvas()');
  assert.equal(paint.photo.turns, 1);
  assert.deepEqual([canvas.width, canvas.height, run('captureCanvasOrientation()')], [300, 400, 3]);
  assert.equal(paint.lineSegments[0].x, 50);
  paint.undo(); assert.equal(paint.photo.turns, 0); assert.equal(paint.photo.source, source);
  paint.redo(); assert.equal(paint.photo.turns, 1);
  f.input('screenOrientation', 1); run('updateScreenOrientation()');
  paint.undo(); assert.equal(document.getElementById('screenOrientation').value, '3');
  const driver = document.getElementById('epddriver');
  driver.options = [{ getAttribute: name => name === 'data-size' ? '4.2_400_300' : 'blackWhiteColor' }];
  run('updateModeButtons = () => {}; updateDitcherOptions()');
  assert.equal(paint.photo.source, source);
  assert.deepEqual([canvas.width, canvas.height, run('captureCanvasOrientation()')], [300, 400, 3]);
  const cache = JSON.parse(f.storage.get('canvasState'));
  paint.resetBaseImage();
  const pending = paint.loadCanvasFromLocalStorage();
  const cached = f.images.at(-1); cached.pixels = f.cached.get(cache.baseDataUrl); cached.onload();
  assert.equal(await pending, true);
  assert.equal(document.getElementById('canvasSize').value, '4.2_400_300');
  assert.equal(document.getElementById('imageFit').value, 'stretch');
  assert.equal(document.getElementById('screenOrientation').value, '3');
  assert.equal(paint.photoFrame.aspect, 0.75);
});

for (const [mode, hint] of [['sixColor', '六色'], ['fourColor', '四色']]) {
  test(`${mode} sends stop before device negotiation or any transfer`, async () => {
    const f = fixture(); f.load(); f.input('ditherMode', mode);
    const messages = [];
    f.sandbox.recordMessage = message => messages.push(message);
    f.run('addLog = recordMessage; showToast = recordMessage;');
    let negotiation = 0; f.sandbox.waitForNegotiatedMtu = () => { negotiation++; throw new Error('must not negotiate'); };
    await f.run('sendImageOperation({})'); assert.equal(negotiation, 0);
    assert.ok(messages.includes(`当前固件不支持发送${hint}图片；可下载预览或导出数组。`));
  });
}

test('image preferences validate ranges and never override the connected color mode', () => {
  const f = fixture();
  f.sandbox.window.localStorage = f.sandbox.localStorage;
  f.nodes.get('ditherAlg').options = [{value:'atkinson'},{value:'none'}];
  f.input('ditherAlg','atkinson');
  f.input('ditherStrength',2.3);
  f.input('ditherContrast',1.6,'change');
  f.input('ditherMode','threeColor');
  f.input('ditherAlg','none');
  f.input('ditherContrast',1);
  f.run('loadImageAdjustments()');
  assert.equal(f.nodes.get('ditherAlg').value,'atkinson');
  assert.equal(Number(f.nodes.get('ditherContrast').value),1.6);
  assert.equal(f.nodes.get('ditherMode').value,'threeColor');
  for (const bad of ['{', '{"algorithm":"none","contrast":1,"strength":7}']) {
    f.storage.set('epd.imageAdjustments.v1',bad);
    f.run('loadImageAdjustments()');
    assert.equal(f.nodes.get('ditherAlg').value,'atkinson');
  }
});
