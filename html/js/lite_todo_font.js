(function (root) {
  'use strict';
  const node = typeof module !== 'undefined' && module.exports;
  const fontBuilder = node ? require('./font_builder.js') : root.EPDWebFonts;
  const MAX_PAYLOAD_BYTES = 1548;
  const cell = 16, ascent = 13, blockBytes = 20, blockData = 18;
  const word = (bytes, offset) => bytes[offset] | bytes[offset + 1] << 8;

  function codepoints(texts) {
    const codes = new Set();
    for (const text of texts) for (const char of text) codes.add(char.codePointAt(0));
    if (codes.size) codes.add(46); // The renderer can append three dots when a title wraps.
    return [...codes].sort((a, b) => a - b);
  }

  async function rasterize(codes, capacity = Infinity) {
    const caches = { canvasCache: new Map(), missingGlyphCache: new Map() };
    let fitted = null;
    for (let pixelSize = cell; pixelSize >= 12; --pixelSize) {
      const glyphs = new Map();
      const options = { ...caches, pixelSize };
      let above = 0, below = 0, widest = 0;
      for (const code of codes) {
        const glyph = await fontBuilder.rasterizeBitmap(code, 1, options);
        glyphs.set(code, glyph);
        widest = Math.max(widest, glyph.width);
        above = Math.max(above, glyph.height + glyph.y);
        below = Math.max(below, -glyph.y);
      }
      if (widest > cell || above + below > cell) continue;
      // Fit the entire font subset to the cell with a common baseline.
      const baseline = Math.max(above, Math.min(ascent, cell - below));
      for (const glyph of glyphs.values()) {
        glyph.x = glyph.width ? Math.max(0, Math.min(glyph.x, cell - glyph.width)) : 0;
        glyph.y = glyph.height ? baseline - glyph.y - glyph.height : 0;
        glyph.advance = Math.max(1, glyph.x + glyph.width, Math.min(cell + 1, glyph.advance));
      }
      fitted = glyphs;
      if (packedLength(glyphs) <= capacity) return glyphs;
    }
    if (fitted) return fitted; // The save preflight reports the exact required capacity.
    throw new Error('待办字形无法放入 16 像素字格，请检查文字或浏览器字体。');
  }

  function packedLength(glyphs) {
    let length = 2;
    for (const glyph of glyphs.values()) length += 5 + Math.ceil(glyph.pixels.length / 8);
    return Math.ceil(length / blockData) * blockBytes;
  }

  function pack(glyphs) {
    const data = [0, 0];
    for (const [code, glyph] of [...glyphs].sort(([a], [b]) => a - b)) {
      const { x, y, width, height, advance, pixels } = glyph;
      data.push(code & 255, code >> 8, advance | (width ? 0 : 0x80), x | y << 4,
        width ? (width - 1) | (height - 1) << 4 : 0);
      for (let offset = 0; offset < pixels.length; offset += 8) {
        let bits = 0;
        for (let bit = 0; bit < 8; ++bit) if (pixels[offset + bit]) bits |= 0x80 >> bit;
        data.push(bits);
      }
    }
    const length = data.length - 2;
    data[0] = length & 255;
    data[1] = length >> 8;
    const blocks = new Uint8Array(packedLength(glyphs));
    // Preserve legacy record boundaries. Older firmware skips the reserved zero code points.
    for (let offset = 0; offset < data.length; offset += blockData)
      blocks.set(data.slice(offset, offset + blockData), offset / blockData * blockBytes + 2);
    return blocks;
  }

  function unpack(blocks) {
    if (!blocks.length || word(blocks, 0)) return null;
    const invalid = () => { throw new Error('设备待办字模格式无效'); };
    if (blocks.length % blockBytes) invalid();
    const data = new Uint8Array(blocks.length / blockBytes * blockData);
    for (let offset = 0; offset < blocks.length; offset += blockBytes) {
      if (word(blocks, offset)) invalid();
      data.set(blocks.subarray(offset + 2, offset + blockBytes), offset / blockBytes * blockData);
    }
    const end = 2 + word(data, 0);
    if (end > data.length || data.length - end >= blockData || data.subarray(end).some(value => value)) invalid();
    const glyphs = new Map();
    let previous = 0x1f;
    for (let offset = 2; offset < end;) {
      if (offset + 5 > end) invalid();
      const code = word(data, offset), flags = data[offset + 2], blank = flags & 0x80;
      const advance = flags & 0x7f, origin = data[offset + 3], dimensions = data[offset + 4];
      const x = origin & 15, y = origin >> 4;
      const width = blank ? 0 : (dimensions & 15) + 1, height = blank ? 0 : (dimensions >> 4) + 1;
      const pixels = new Uint8Array(width * height);
      offset += 5;
      const next = offset + Math.ceil(pixels.length / 8);
      if (code <= previous || (code >= 0x7f && code < 0xa0) || (code >= 0xd800 && code <= 0xdfff) || code > 0xfffd ||
          !advance || advance > cell + 1 || x + width > cell || x + width > advance || y + height > cell || next > end) invalid();
      for (let i = 0; i < pixels.length; ++i) pixels[i] = Number(!!(data[offset + (i >> 3)] & (0x80 >> (i & 7))));
      glyphs.set(code, { x, y, width, height, advance, pixels });
      previous = code;
      offset = next;
    }
    return glyphs;
  }

  const api = { MAX_PAYLOAD_BYTES, codepoints, rasterize, packedLength, pack, unpack };
  if (node) module.exports = api;
  else root.EPDLiteTodoFont = api;
})(globalThis);
