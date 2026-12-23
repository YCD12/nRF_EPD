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
    uint16_t previous = 0x7fU;
    for (const uint8_t *entry = glyphs; entry < end; entry += glyph_bytes) {
        uint16_t code = le16(entry);
        if (code <= previous) return false;
        previous = code;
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

volatile uint32_t todo_next_check;

static uint32_t select_todo(const uint8_t *data, uint32_t now, bool time_valid)
{
    uint32_t selection = 0U;
    uint32_t next = now + 60U;
    if (!data) {
        todo_next_check = next;
        return selection;
    }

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
                                           resource_get_u32(record + 8), now, lead_s, retain_s, &next);
        if (phase == TODO_PHASE_HIDDEN) continue;
        selection |= (uint32_t)phase << (3U * index);
        --available;
    }
    todo_next_check = next;
    return selection;
}

uint32_t lite_personal_todo_selection(uint32_t now, bool time_valid)
{
    return select_todo(lite_personal_data(LITE_TODO_TYPE, NULL), now, time_valid);
}

void lite_personal_draw_todo(Adafruit_GFX *gfx, uint32_t now, bool time_valid)
{
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    GFX_setFontMode(gfx, 1);
    GFX_fillRect(gfx, 0, 0, gfx->_width, 26, GFX_BLACK);
    GFX_setTextColor(gfx, GFX_WHITE, GFX_BLACK);
    const uint8_t *data = lite_personal_data(LITE_TODO_TYPE, NULL);
    int16_t baseline = 42, marker_size = 6, marker_offset = 8;
    unsigned total = data ? le16(data + 6U) : 0U, remaining = total;
    for (unsigned index = 0; index < total; ++index) {
        if (data[TODO_ITEMS_HEADER_SIZE + index * TODO_ITEMS_RECORD_SIZE + 12U] & TODO_ITEM_COMPLETED)
            --remaining;
    }
    /* Lite validates at most eight saved records. Both counters fit in one digit. */
    char title[] = "TODO 0/0";
    title[5] = '0' + remaining;
    title[7] = '0' + total;
    GFX_setCursor(gfx, 10, 17);
    GFX_puts(gfx, title);
    uint32_t selection = select_todo(data, now, time_valid);
    GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
    if (!selection) {
        GFX_setCursor(gfx, (gfx->_width - 56) / 2, gfx->_height / 2 + 1);
        GFX_puts(gfx, "NO TASKS");
        return;
    }

    int16_t row_height = (gfx->_height - 36) / data[8];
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
        draw_personal_text(gfx, LITE_TODO_TYPE, record + 14U, record[13], 22, baseline, gfx->_width - 32,
                           GFX_BLACK, phase == TODO_PHASE_EXPIRED);
        baseline += row_height;
    }
}
