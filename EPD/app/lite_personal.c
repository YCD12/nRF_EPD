#include "lite_personal.h"
#include "calendar_annotations.h"
#include "todo_items.h"
#include "fonts.h"
#include "resource_store.h"
#include <string.h>

#define GLYPH_BYTES 20U
#define GLYPH_SIDE 12U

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

static const uint8_t *glyph_find(const uint8_t *glyph, const uint8_t *end, uint16_t code)
{
    for (; glyph < end; glyph += GLYPH_BYTES) {
        if (le16(glyph) == code) return glyph + 2;
    }
    return NULL;
}

bool lite_personal_valid(uint8_t type, const uint8_t *bytes, uint16_t length)
{
    if (!bytes || length < 18U) return false;
    uint16_t size = le16(bytes);
    if (size < 16U || size > length - 2U || (length - 2U - size) % GLYPH_BYTES)
        return false;
    const uint8_t *data = bytes + 2U;
    const uint8_t *glyphs = data + size;
    const uint8_t *end = bytes + length;
    uint16_t previous = 0x7fU;
    for (const uint8_t *entry = glyphs; entry < end; entry += GLYPH_BYTES) {
        uint16_t code = le16(entry);
        if (code <= previous) return false;
        previous = code;
    }
    uint16_t count = le16(data + 6);
    bool anno = type == LITE_ANNO_TYPE;
    unsigned stride = anno ? 16U : 80U;
    if (data[5] != stride) return false;
    if (anno) {
        if (memcmp(data, "ANNO", 4) || data[4] != 1U || count > 32U ||
            size != 16U + stride * count) return false;
    } else {
        if (type != LITE_TODO_TYPE || memcmp(data, "TODO", 4) || data[4] != 4U ||
            count > 8U || size != 21U + stride * count || data[8] < 1U || data[8] > 8U ||
            data[9] != 9U || resource_get_u32(data + 10) || data[14] || data[15] || glyphs[-5])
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
            if (!id || resource_get_u32(record + 4) || resource_get_u32(record + 8) ||
                (record[12] & ~2U) != 1U || !text_len || text_len > 64U) return false;
            for (unsigned other = 0; other < index; ++other)
                if (resource_get_u32(data + 16U + other * stride) == id) return false;
        }
        const uint8_t *text = record + (anno ? 6U : 14U);
        const uint8_t *limit = text + text_len;
        while (text < limit) {
            uint16_t code = text_next(&text, limit);
            if (!code || (code > 0x7e && !glyph_find(glyphs, end, code))) return false;
        }
    }
    return true;
}

const uint8_t *lite_personal_data(uint8_t type, uint16_t *length)
{
    const uint8_t *bytes = lite_store_view(type, NULL, NULL, NULL);
    if (!bytes) return NULL;
    if (length) *length = le16(bytes);
    return bytes + 2;
}

int16_t lite_personal_text(Adafruit_GFX *gfx, uint8_t type, const char *text,
                           int16_t x, int16_t baseline, int16_t width, uint16_t color)
{
    uint16_t length = 0;
    const uint8_t *bytes = lite_store_view(type, &length, NULL, NULL);
    if (!bytes) return 0;
    const uint8_t *glyphs = bytes + 2U + le16(bytes);
    const uint8_t *cursor = (const uint8_t *)text, *end = cursor + strlen(text);
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    GFX_setFontMode(gfx, 1);
    GFX_setTextColor(gfx, color, GFX_WHITE);
    int16_t used = 0, line_y = baseline;
    while (cursor < end) {
        uint16_t code = text_next(&cursor, end);
        if (!code) break;
        char ascii[2] = {(char)code, 0};
        int16_t advance = code < 0x7f ? GFX_getUTF8Width(gfx, ascii) : GLYPH_SIDE + 1U;
        if (used + advance > width) {
            if (type == LITE_ANNO_TYPE || baseline < 0 || line_y != baseline) break;
            used = 0;
            line_y += 16;
        }
        if (baseline >= 0 && code < 0x7f) {
            GFX_setCursor(gfx, x + used, line_y);
            GFX_puts(gfx, ascii);
        } else if (baseline >= 0) {
            const uint8_t *bitmap = glyph_find(glyphs, bytes + length, code);
            if (bitmap) {
                for (unsigned pixel = 0; pixel < GLYPH_SIDE * GLYPH_SIDE; ++pixel) {
                    if (bitmap[pixel / 8U] & (0x80U >> (pixel % 8U)))
                        GFX_drawPixel(gfx, x + used + pixel % GLYPH_SIDE,
                                      line_y - 10 + pixel / GLYPH_SIDE, color);
                }
            }
        }
        used += advance;
    }
    return used;
}

void lite_personal_draw_todo(Adafruit_GFX *gfx)
{
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    GFX_setFontMode(gfx, 1);
    GFX_fillRect(gfx, 0, 0, 400, 26, GFX_BLACK);
    GFX_setTextColor(gfx, GFX_WHITE, GFX_BLACK);
    GFX_setCursor(gfx, 10, 17);
    GFX_puts(gfx, "TODO");
    const uint8_t *data = lite_personal_data(LITE_TODO_TYPE, NULL);
    unsigned shown = 0;
    if (data) {
        unsigned count = le16(data + 6);
        for (unsigned index = 0; index < count && shown < data[8]; ++index) {
            const uint8_t *record = data + 16U + index * 80U;
            if (record[12] & 2U) continue;
            int16_t baseline = 42 + (int16_t)shown * (264 / data[8]);
            char text[65];
            memcpy(text, record + 14U, record[13]);
            text[record[13]] = 0;
            GFX_fillRect(gfx, 8, baseline - 8, 6, 6, GFX_BLACK);
            lite_personal_text(gfx, LITE_TODO_TYPE, text, 22, baseline,
                               368, GFX_BLACK);
            ++shown;
        }
    }
    if (!shown) {
        GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
        GFX_setCursor(gfx, 172, 151);
        GFX_puts(gfx, "NO TASKS");
    }
}
