#include "lite_personal.h"
#include "calendar_annotations.h"
#include "epd_features.h"
#include "todo_items.h"
#include "fonts.h"
#include "resource_store.h"
#include <stddef.h>
#include <string.h>

#define GLYPH_BYTES 20U
#define GLYPH_SIDE 12U
#define ANNO_NATIVE_FONT 1U
#define ANNO_NATIVE_FONT_OFFSET 10U /* 2-byte envelope + ANNO header byte 8 */
#define ANNO_NATIVE_GLYPH_BYTES 34U

static uint16_t le16(const uint8_t *bytes)
{
    return bytes[0] | ((uint16_t)bytes[1] << 8);
}

static uint16_t text_next(const uint8_t **cursor, const uint8_t *end)
{
    const uint8_t *bytes = *cursor;
    if (bytes == end) return 0;
    uint16_t value = *bytes++;
    uint16_t minimum = 0;
    unsigned continuation = 0;
    if (value >= 0xe0 && value <= 0xef) {
        value &= 0x0f; continuation = 2; minimum = 0x800;
    } else if (value >= 0xc2 && value <= 0xdf) {
        value &= 0x1f; continuation = 1; minimum = 0x80;
    } else if (value >= 0x7f) return 0;
    while (continuation--) {
        if (bytes == end || (*bytes & 0xc0) != 0x80) return 0;
        value = (uint16_t)((value << 6) | (*bytes++ & 0x3f));
    }
    if (value < 0x20 || value < minimum || (value >= 0xd800 && value <= 0xdfff) ||
        value >= 0xfffe || (value >= 0x80 && value < 0xa0)) return 0;
    *cursor = bytes;
    return value;
}

static const uint8_t *glyph_find(const uint8_t *glyph, const uint8_t *end, uint16_t code,
                                 unsigned glyph_bytes)
{
    for (; glyph < end; glyph += glyph_bytes) {
        if (le16(glyph) == code) return glyph + 2;
    }
    return NULL;
}

#if EPD_FEATURE_LITE_TODO_16PX
enum { TODO_FONT_CELL = 16, TODO_FONT_ASCENT = 13, TODO_FONT_GLYPH_HEADER = 5 };

typedef struct {
    uint16_t bitmap;
    uint8_t advance, x, y, width, height;
} todo_font_glyph_t;

/* Zero code points at each legacy record boundary keep the extension from
 * being interpreted as glyphs by older firmware. */
static uint8_t todo_font_byte(const uint8_t *blocks, uint16_t offset)
{
    return blocks[offset / 18U * GLYPH_BYTES + 2U + offset % 18U];
}

static uint16_t todo_font_word(const uint8_t *blocks, uint16_t offset)
{
    return todo_font_byte(blocks, offset) | (uint16_t)todo_font_byte(blocks, offset + 1U) << 8;
}

static uint16_t todo_font_end(const uint8_t *blocks, uint16_t length)
{
    if (length < GLYPH_BYTES || le16(blocks)) return 0;
    unsigned end = 2U + todo_font_word(blocks, 0), capacity = length / GLYPH_BYTES * 18U;
    return end <= capacity && end + 18U > capacity ? end : 0;
}

static uint16_t todo_font_read_glyph(const uint8_t *blocks, uint16_t offset, todo_font_glyph_t *glyph)
{
    uint8_t advance = todo_font_byte(blocks, offset + 2U);
    uint8_t origin = todo_font_byte(blocks, offset + 3U), dimensions = todo_font_byte(blocks, offset + 4U);
    glyph->advance = advance & 0x7fU;
    glyph->x = origin & 15U;
    glyph->y = origin >> 4;
    glyph->width = advance & 0x80U ? 0U : (dimensions & 15U) + 1U;
    glyph->height = advance & 0x80U ? 0U : (dimensions >> 4) + 1U;
    glyph->bitmap = offset + TODO_FONT_GLYPH_HEADER;
    return glyph->bitmap + (glyph->width * glyph->height + 7U) / 8U;
}

static bool todo_font_find(const uint8_t *blocks, uint16_t end, uint16_t code, todo_font_glyph_t *glyph)
{
    for (uint16_t offset = 2U; offset + TODO_FONT_GLYPH_HEADER <= end;) {
        uint16_t current = todo_font_word(blocks, offset);
        if (current > code) break;
        offset = todo_font_read_glyph(blocks, offset, glyph);
        if (current == code) return offset <= end;
    }
    return false;
}

static bool todo_font_valid(const uint8_t *blocks, uint16_t length, uint16_t end)
{
    if (!end) return false;
    for (uint16_t at = 0; at < length; at += GLYPH_BYTES)
        if (le16(blocks + at)) return false;
    uint16_t offset = 2U, previous = 0x1fU;
    while (offset + TODO_FONT_GLYPH_HEADER <= end) {
        uint16_t code = todo_font_word(blocks, offset);
        if (code <= previous || (code >= 0x7fU && code < 0xa0U) ||
            (code >= 0xd800U && code <= 0xdfffU) || code > 0xfffdU) return false;
        todo_font_glyph_t glyph;
        offset = todo_font_read_glyph(blocks, offset, &glyph);
        if (!glyph.advance || glyph.advance > TODO_FONT_CELL + 1U || glyph.x + glyph.width > TODO_FONT_CELL ||
            glyph.x + glyph.width > glyph.advance || glyph.y + glyph.height > TODO_FONT_CELL) return false;
        previous = code;
    }
    if (offset != end) return false;
    for (; offset < length / GLYPH_BYTES * 18U; ++offset)
        if (todo_font_byte(blocks, offset)) return false;
    return true;
}
#endif

bool lite_personal_valid(uint8_t type, const uint8_t *bytes, uint16_t length)
{
    if (!bytes || length < 18U) return false;
    uint16_t size = le16(bytes);
    bool anno = type == LITE_ANNO_TYPE;
    unsigned glyph_bytes = anno && bytes[ANNO_NATIVE_FONT_OFFSET] == ANNO_NATIVE_FONT
        ? ANNO_NATIVE_GLYPH_BYTES : GLYPH_BYTES;
    if (size < 16U || size > length - 2U || (length - 2U - size) % glyph_bytes)
        return false;
    const uint8_t *data = bytes + 2U;
    const uint8_t *glyphs = data + size;
    const uint8_t *end = bytes + length;
#if EPD_FEATURE_LITE_TODO_16PX
    uint16_t font_end = 0;
    if (type == LITE_TODO_TYPE && glyphs < end && !le16(glyphs)) {
        font_end = todo_font_end(glyphs, end - glyphs);
        if (!todo_font_valid(glyphs, end - glyphs, font_end)) return false;
    } else
#endif
    {
        uint16_t previous = 0x7fU;
        for (const uint8_t *entry = glyphs; entry < end; entry += glyph_bytes) {
            uint16_t code = le16(entry);
            if (code <= previous) return false;
            previous = code;
        }
    }
    uint16_t count = le16(data + 6);
    unsigned stride = anno ? 16U : TODO_ITEMS_RECORD_SIZE;
    if (data[5] != stride) return false;
    if (anno) {
        if (resource_get_u32(data) != CALENDAR_ANNOTATIONS_MAGIC || data[4] != 1U || count > 32U ||
            size != 16U + stride * count) return false;
    } else {
        if (type != LITE_TODO_TYPE || resource_get_u32(data) != TODO_ITEMS_MAGIC || data[4] != TODO_ITEMS_TIMING_VERSION ||
            count > LITE_TODO_MAX_RECORDS || size != 21U + stride * count ||
            data[8] < 1U || data[8] > TODO_ITEMS_MAX_VISIBLE || data[9] != 9U ||
            resource_get_u32(data + 10) || data[14] || data[15] || glyphs[-5] ||
            le16(glyphs - 4) > TODO_ITEMS_MAX_TIMING_MINUTES ||
            le16(glyphs - 2) > TODO_ITEMS_MAX_TIMING_MINUTES)
            return false;
    }
#if EPD_FEATURE_LITE_TODO_16PX
    todo_font_glyph_t glyph;
    if (font_end && count && !todo_font_find(glyphs, font_end, '.', &glyph)) return false;
#endif
    uint32_t last_date = 0;
    for (unsigned index = 0; index < count; ++index) {
        const uint8_t *record = data + 16U + index * stride;
        uint8_t text_len = record[anno ? 5 : 13];
        if (anno) {
            uint32_t date = ((uint32_t)le16(record) << 16) | (record[2] << 8) | record[3];
            if (date <= last_date || record[2] < 1 || record[2] > 12 || record[3] < 1 ||
                record[3] > 31 || !(record[4] & 1U) || (record[4] & 0xc0U) ||
                ((record[4] >> 3) & 3U) > 2U || text_len > 9U) return false;
            last_date = date;
        } else {
            uint32_t id = resource_get_u32(record);
            uint32_t start = resource_get_u32(record + 4), end = resource_get_u32(record + 8);
            uint8_t flags = record[12];
            if (!id || (flags & ~(TODO_ITEM_PERMANENT | TODO_ITEM_COMPLETED)) ||
                ((flags & TODO_ITEM_PERMANENT) ? (start || end) : end <= start) ||
                !text_len || text_len > TODO_ITEMS_TEXT_MAX) return false;
            for (unsigned other = 0; other < index; ++other)
                if (resource_get_u32(data + 16U + other * stride) == id) return false;
        }
        const uint8_t *text = record + (anno ? 6U : 14U);
        const uint8_t *limit = text + text_len;
        while (text < limit) {
            uint16_t code = text_next(&text, limit);
            if (!code) return false;
#if EPD_FEATURE_LITE_TODO_16PX
            if (font_end) {
                if (!todo_font_find(glyphs, font_end, code, &glyph)) return false;
                continue;
            }
#endif
            if (code > 0x7e && !glyph_find(glyphs, end, code, glyph_bytes)) return false;
        }
    }
    return true;
}

const uint8_t *lite_personal_data(uint8_t type, uint16_t *length)
{
    uint16_t stored;
    const uint8_t *bytes = lite_store_view(type, &stored, NULL, NULL);
    if (!bytes || stored < 18U) return NULL;
    if (length) *length = le16(bytes);
    return bytes + 2;
}

static int16_t draw_personal_text(Adafruit_GFX *gfx, uint8_t type, const uint8_t *cursor,
                                  size_t text_length,
                                  int16_t x, int16_t baseline, int16_t width, uint16_t color,
                                  bool strike)
{
    uint16_t length = 0;
    const uint8_t *bytes = lite_store_view(type, &length, NULL, NULL);
    if (!bytes) return 0;
    const uint8_t *glyphs = bytes + 2U + le16(bytes);
    const uint8_t *end = cursor + text_length;
    const bool annotation = type == LITE_ANNO_TYPE;
    const bool native = annotation && bytes[ANNO_NATIVE_FONT_OFFSET] == ANNO_NATIVE_FONT;
    const unsigned glyph_bytes = native ? ANNO_NATIVE_GLYPH_BYTES : GLYPH_BYTES;
    const unsigned source_side = GLYPH_SIDE + 4U * native;
    const unsigned side = GLYPH_SIDE + 4U * annotation;
    const unsigned step = 4U - annotation + native;
    const int16_t ascent = 10 + annotation * (LITE_ANNOTATION_GLYPH_ASCENT - 10);
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    /* Annotation width checks only need the font metrics. */
    if (!LITE_ANNO_MAX || baseline >= 0) {
        GFX_setFontMode(gfx, 1);
        GFX_setTextColor(gfx, color, GFX_WHITE);
    }
    int16_t used = 0, line_y = baseline;
    while (cursor < end) {
        uint16_t code = text_next(&cursor, end);
        if (!code) break;
        int16_t advance = side + 1U;
        if (code < 0x7f) {
            gfx->u8g2.font_decode.glyph_width = 0;
            advance = u8g2_GetGlyphWidth(&gfx->u8g2, code);
            if (gfx->u8g2.font_decode.glyph_width)
                advance = gfx->u8g2.font_decode.glyph_width + gfx->u8g2.glyph_x_offset;
        }
        if (used + advance > width) {
            if (annotation || baseline < 0 || line_y != baseline) break;
            if (strike && used) GFX_drawFastHLine(gfx, x, line_y - 5, used, color);
            used = 0;
            line_y += 16;
        }
        if (baseline >= 0 && code < 0x7f) {
            GFX_drawGlyph(gfx, x + used, line_y, code);
        } else if (baseline >= 0) {
            const uint8_t *bitmap = glyph_find(glyphs, bytes + length, code, glyph_bytes);
            if (bitmap) {
                for (unsigned row = 0; row < side; ++row) {
                    unsigned start = (row * step / 4U) * source_side;
                    for (unsigned col = 0; col < side; ++col) {
                        unsigned pixel = start + col * step / 4U;
                        if (bitmap[pixel / 8U] & (0x80U >> (pixel % 8U)))
                            GFX_drawPixel(gfx, x + used + (int16_t)col, line_y - ascent + (int16_t)row, color);
                    }
                }
            }
        }
        used += advance;
    }
    if (strike && used) GFX_drawFastHLine(gfx, x, line_y - 5, used, color);
    return used;
}

int16_t lite_annotation_text(Adafruit_GFX *gfx, const char *text, int16_t x,
                             int16_t baseline, int16_t width, uint16_t color)
{
    return draw_personal_text(gfx, LITE_ANNO_TYPE, (const uint8_t *)text, strlen(text),
                              x, baseline, width, color, false);
}

static uint32_t select_todo(const uint8_t *data, uint32_t now, bool time_valid)
{
    uint32_t selection = 0U;
    if (!data) return selection;

    unsigned count = le16(data + 6);
    const uint8_t *records = data + TODO_ITEMS_HEADER_SIZE;
    const uint8_t *timing = records + count * TODO_ITEMS_RECORD_SIZE + 1U;
    uint32_t lead_s = (uint32_t)le16(timing) * 60U, retain_s = (uint32_t)le16(timing + 2) * 60U;
    unsigned available = data[8];
    for (unsigned index = 0; index < count && available; ++index) {
        const uint8_t *record = records + index * TODO_ITEMS_RECORD_SIZE;
        uint8_t flags = record[12];
        if (!time_valid && !(flags & TODO_ITEM_PERMANENT)) continue;
        todo_phase_t phase = todo_phase_at(flags, resource_get_u32(record + 4),
                                           resource_get_u32(record + 8), now, lead_s, retain_s);
        if (phase == TODO_PHASE_HIDDEN) continue;
        selection |= (uint32_t)phase << (3U * index);
        --available;
    }
    return selection;
}

uint32_t lite_personal_todo_selection(uint32_t now, bool time_valid)
{
    return select_todo(lite_personal_data(LITE_TODO_TYPE, NULL), now, time_valid);
}

#if EPD_FEATURE_LITE_TODO_16PX
enum {
    TODO_420_TEXT_X = 22,
    TODO_420_LINE_STEP = 17,
    TODO_420_STRIKE_OFFSET = 7,
};

typedef struct {
    const uint8_t *glyphs, *end;
    uint16_t uploaded_end;
} todo_420_font_t;

/* Scale the 12px fallback glyphs into the calendar font's 16px cell. Scale
 * pixel edges so thin strokes stay solid and negative bearings stay aligned. */
static int16_t todo_420_scale(int16_t coordinate)
{
    return (4 * coordinate + (coordinate < 0 ? -1 : 1)) / 3;
}

static void todo_420_scaled_run(Adafruit_GFX *gfx, int16_t x, int16_t y, int16_t length, uint16_t color)
{
    int16_t left = todo_420_scale(x), top = todo_420_scale(y);
    GFX_fillRect(gfx, gfx->tx + left, gfx->ty + top,
                 todo_420_scale(x + length) - left, todo_420_scale(y + 1) - top, color);
}

static void todo_420_font_run(u8g2_font_t *font, int16_t x, int16_t y, int16_t length,
                              uint8_t direction, uint16_t color)
{
    (void)direction; /* The Lite panel renders fonts left to right. */
    Adafruit_GFX *gfx = (Adafruit_GFX *)((char *)font - offsetof(Adafruit_GFX, u8g2));
    todo_420_scaled_run(gfx, x, y, length, color);
}

static int8_t todo_420_calendar_advance(Adafruit_GFX *gfx, uint16_t code)
{
    /* The ASCII subset of WQY12 contains the ten digits. */
    if (code < 0x7fU && (code < '0' || code > '9')) return 0;
    GFX_setFont(gfx, u8g2_font_wqy12_t_lunar);
    return u8g2_GetGlyphWidth(&gfx->u8g2, code);
}

static int16_t todo_420_advance(Adafruit_GFX *gfx, const todo_420_font_t *font, uint16_t code)
{
    if (font->uploaded_end) {
        todo_font_glyph_t glyph;
        return todo_font_find(font->glyphs, font->uploaded_end, code, &glyph) ? glyph.advance : 0;
    }
    int8_t advance = todo_420_calendar_advance(gfx, code);
    if (advance) return advance;
    if (code >= 0x7fU) return TODO_FONT_CELL + 1;
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    return todo_420_scale(u8g2_GetGlyphWidth(&gfx->u8g2, code));
}

static int16_t draw_uploaded_glyph(Adafruit_GFX *gfx, const todo_420_font_t *font, uint16_t code,
                                   int16_t x, int16_t baseline)
{
    todo_font_glyph_t glyph;
    if (!todo_font_find(font->glyphs, font->uploaded_end, code, &glyph)) return 0;
    int16_t left = x + glyph.x, top = baseline - TODO_FONT_ASCENT + glyph.y;
    uint8_t bits = 0;
    unsigned pixel = 0;
    for (unsigned row = 0; row < glyph.height; ++row) {
        for (unsigned col = 0; col < glyph.width; ++col, ++pixel) {
            if (!(pixel % 8U)) bits = todo_font_byte(font->glyphs, glyph.bitmap + pixel / 8U);
            if (bits & 0x80U) GFX_drawPixel(gfx, left + col, top + row, GFX_BLACK);
            bits <<= 1;
        }
    }
    return glyph.advance;
}

static int16_t draw_todo_420_line(Adafruit_GFX *gfx, const uint8_t *text, const uint8_t *end,
                                  const todo_420_font_t *font,
                                  int16_t x, int16_t baseline)
{
    void (*font_run)(u8g2_font_t *, int16_t, int16_t, int16_t, uint8_t, uint16_t) = gfx->u8g2.draw_hv_line;
    int16_t used = 0;
    while (text < end) {
        uint16_t code = text_next(&text, end);
        if (!code) break;
        if (font && font->uploaded_end) {
            used += draw_uploaded_glyph(gfx, font, code, x + used, baseline);
            continue;
        }
        if (font && todo_420_calendar_advance(gfx, code)) {
            gfx->u8g2.draw_hv_line = font_run;
            GFX_setFontMode(gfx, 1);
            /* Align the calendar's CJK glyphs with the fallback's 16px bounds. */
            used += GFX_drawGlyph(gfx, x + used, baseline + (code >= 0x7fU), code);
            continue;
        }
        GFX_setCursor(gfx, x + used, baseline);
        if (code < 0x7fU) {
            GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
            GFX_setFontMode(gfx, 1);
            gfx->u8g2.draw_hv_line = todo_420_font_run;
            used += todo_420_scale(GFX_drawGlyph(gfx, 0, 0, code));
            continue;
        }
        const uint8_t *bitmap = font ? glyph_find(font->glyphs, font->end, code, GLYPH_BYTES) : NULL;
        if (bitmap) {
            for (unsigned pixel = 0; pixel < GLYPH_SIDE * GLYPH_SIDE; ++pixel) {
                if (bitmap[pixel / 8U] & (0x80U >> (pixel % 8U)))
                    todo_420_scaled_run(gfx, pixel % GLYPH_SIDE, (int16_t)(pixel / GLYPH_SIDE) - 10,
                                        1, GFX_BLACK);
            }
        }
        used += TODO_FONT_CELL + 1;
    }
    gfx->u8g2.draw_hv_line = font_run;
    return used;
}

static int16_t draw_todo_420_ascii(Adafruit_GFX *gfx, const char *text, const todo_420_font_t *font,
                                   int16_t x, int16_t y)
{
    const uint8_t *start = (const uint8_t *)text;
    return draw_todo_420_line(gfx, start, start + strlen(text), font, x, y);
}

static void draw_todo_420_text(Adafruit_GFX *gfx, const uint8_t *record,
                               const todo_420_font_t *font,
                               int16_t baseline, int16_t row_height, bool strike)
{
    int16_t row_top = baseline - TODO_FONT_ASCENT;
    int32_t page = gfx->py + (int32_t)gfx->current_page * gfx->page_height;
    if (gfx->rotation == GFX_ROTATE_0 && (row_top >= page + gfx->page_height || row_top + row_height <= page)) return;
    const uint8_t *text = record + 14U, *end = text + record[13];
    int16_t width = gfx->_width - 32, dots_width = 3 * todo_420_advance(gfx, font, '.');
    int16_t lines = 1 + (row_height - TODO_FONT_CELL) / TODO_420_LINE_STEP;
    for (; lines && text < end; --lines, baseline += TODO_420_LINE_STEP) {
        const uint8_t *fitted = text, *with_dots = text;
        int16_t used = 0;
        while (fitted < end) {
            const uint8_t *next = fitted;
            uint16_t code = text_next(&next, end);
            if (!code) return;
            int16_t advance = todo_420_advance(gfx, font, code);
            if (used + advance > width) break;
            used += advance;
            fitted = next;
            if (used + dots_width <= width) with_dots = fitted;
        }
        bool ellipsis = lines == 1 && fitted < end;
        used = draw_todo_420_line(gfx, text, ellipsis ? with_dots : fitted, font,
                                  TODO_420_TEXT_X, baseline);
        if (ellipsis) used += draw_todo_420_ascii(gfx, "...", font, TODO_420_TEXT_X + used, baseline);
        if (strike && used)
            GFX_drawFastHLine(gfx, TODO_420_TEXT_X, baseline - TODO_420_STRIKE_OFFSET, used, GFX_BLACK);
        text = fitted;
    }
}
#endif

void lite_personal_draw_todo(Adafruit_GFX *gfx, uint32_t now, bool time_valid)
{
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    GFX_setFontMode(gfx, 1);
    GFX_fillRect(gfx, 0, 0, gfx->_width, 26, GFX_BLACK);
    GFX_setTextColor(gfx, GFX_WHITE, GFX_BLACK);
#if EPD_FEATURE_LITE_TODO_16PX
    uint16_t stored = 0;
    const uint8_t *raw = lite_store_view(LITE_TODO_TYPE, &stored, NULL, NULL);
    const uint8_t *data = raw && stored >= 18U ? raw + 2U : NULL;
    int16_t baseline = 45, marker_size = 8, marker_offset = 10;
#else
    const uint8_t *data = lite_personal_data(LITE_TODO_TYPE, NULL);
    int16_t baseline = 42, marker_size = 6, marker_offset = 8;
#endif
    unsigned total = data ? le16(data + 6U) : 0U, remaining = total;
    for (unsigned index = 0; index < total; ++index) {
        if (data[TODO_ITEMS_HEADER_SIZE + index * TODO_ITEMS_RECORD_SIZE + 12U] & TODO_ITEM_COMPLETED)
            --remaining;
    }
    /* Lite validates at most eight saved records. Both counters fit in one digit. */
    char title[] = "TODO 0/0";
    title[5] = '0' + remaining;
    title[7] = '0' + total;
#if EPD_FEATURE_LITE_TODO_16PX
    draw_todo_420_ascii(gfx, title, NULL, 10, 19);
#else
    GFX_setCursor(gfx, 10, 17);
    GFX_puts(gfx, title);
#endif
    uint32_t selection = select_todo(data, now, time_valid);
    GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
    if (!selection) {
#if EPD_FEATURE_LITE_TODO_16PX
        const char *label = "NO TASKS";
        int16_t text_width = todo_420_scale(GFX_getUTF8Width(gfx, label));
        draw_todo_420_ascii(gfx, label, NULL, (gfx->_width - text_width) / 2, gfx->_height / 2 + 3);
#else
        GFX_setCursor(gfx, (gfx->_width - 56) / 2, gfx->_height / 2 + 1);
        GFX_puts(gfx, "NO TASKS");
#endif
        return;
    }

    int16_t row_height = (gfx->_height - 36) / data[8];
#if EPD_FEATURE_LITE_TODO_16PX
    todo_420_font_t font = {.glyphs = data + le16(raw), .end = raw + stored};
    font.uploaded_end = todo_font_end(font.glyphs, font.end - font.glyphs);
#endif
    const uint8_t *record = data + TODO_ITEMS_HEADER_SIZE;
    for (; selection; selection >>= 3, record += TODO_ITEMS_RECORD_SIZE) {
        todo_phase_t phase = (todo_phase_t)(selection & 7U);
        if (phase == TODO_PHASE_HIDDEN) continue;
        int16_t mark = baseline - marker_offset;
        if (phase == TODO_PHASE_RESIDENT) {
            GFX_fillRect(gfx, 8, mark, marker_size, marker_size, GFX_BLACK);
        } else {
            uint16_t color = phase == TODO_PHASE_ACTIVE ? GFX_RED : GFX_BLACK;
            GFX_drawRect(gfx, 8, mark, marker_size, marker_size, color);
            if (phase == TODO_PHASE_ACTIVE) GFX_drawRect(gfx, 9, mark + 1, marker_size - 2, marker_size - 2, color);
            if (phase == TODO_PHASE_EXPIRED) GFX_drawFastHLine(gfx, 9, mark + 3, marker_size - 2, color);
        }
#if EPD_FEATURE_LITE_TODO_16PX
        draw_todo_420_text(gfx, record, &font, baseline, row_height, phase == TODO_PHASE_EXPIRED);
#else
        draw_personal_text(gfx, LITE_TODO_TYPE, record + 14U, record[13], 22, baseline, gfx->_width - 32,
                           GFX_BLACK, phase == TODO_PHASE_EXPIRED);
#endif
        baseline += row_height;
    }
}
