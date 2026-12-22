#include <assert.h>
#include <string.h>
#include <stdio.h>
#include "Adafruit_GFX.h"

/* Every RGB565 input must retain the mono/BWR color mapping, regardless of
 * the previous pixel or its position within the byte. */
static void test_pixel_planes(void)
{
    static const uint8_t seeds[] = {0x00, 0xff, 0xa5};
    Adafruit_GFX gfx;
    for (unsigned three_color = 0; three_color < 2; ++three_color) {
        if (three_color) GFX_begin_3c(&gfx, 8, 1, 2);
        else GFX_begin(&gfx, 8, 1, 1);
        for (unsigned seed = 0; seed < sizeof(seeds); ++seed) {
            for (unsigned x = 0; x < 8; ++x) {
                const uint8_t mask = 0x80U >> x;
                for (uint32_t color = 0; color <= UINT16_MAX; ++color) {
                    gfx.buffer[0] = gfx.buffer[1] = seeds[seed];
                    gfx.buffer[2] = 0x5a;
                    GFX_drawPixel(&gfx, x, 0, (uint16_t)color);
                    bool black = three_color ? color == GFX_BLACK : color != GFX_WHITE;
                    assert(((gfx.buffer[0] & mask) == 0) == black);
                    assert((gfx.buffer[0] & (uint8_t)~mask) == (seeds[seed] & (uint8_t)~mask));
                    if (three_color) {
                        bool red = color != GFX_BLACK && color != GFX_WHITE;
                        assert(((gfx.color[0] & mask) == 0) == red);
                        assert((gfx.color[0] & (uint8_t)~mask) == (seeds[seed] & (uint8_t)~mask));
                    } else {
                        assert(gfx.buffer[1] == seeds[seed]);
                    }
                    assert(gfx.buffer[2] == 0x5a);
                }
            }
        }
    }
#if !GFX_FIXED_BWR_PANEL
    /* The packed four-color branch shares neither BWR plane. */
    static const uint16_t colors[] = {GFX_BLACK, GFX_WHITE, GFX_YELLOW, GFX_RED};
    GFX_begin_4c(&gfx, 8, 1, 2);
    for (unsigned x = 0; x < 8; ++x) {
        const unsigned shift = 6U - 2U * (x % 4U);
        const uint8_t mask = 3U << shift;
        for (unsigned color = 0; color < 4; ++color) {
            memset(gfx.buffer, 0xa5, 3);
            GFX_drawPixel(&gfx, x, 0, colors[color]);
            assert(((gfx.buffer[x / 4U] & mask) >> shift) == color);
            assert((gfx.buffer[x / 4U] & (uint8_t)~mask) == (0xa5 & (uint8_t)~mask));
            assert(gfx.buffer[1U - x / 4U] == 0xa5);
            assert(gfx.buffer[2] == 0xa5);
        }
    }
#endif
}

/* Preserve the original full-circle rasterizer as a pixel equivalence oracle. */
static void reference_circle(Adafruit_GFX* gfx, int16_t x0, int16_t y0,
                             int16_t r, uint16_t color)
{
    int16_t f = 1 - r;
    int16_t ddF_x = 1;
    int16_t ddF_y = -2 * r;
    int16_t x = 0;
    int16_t y = r;

    GFX_drawPixel(gfx, x0, y0 + r, color);
    GFX_drawPixel(gfx, x0, y0 - r, color);
    GFX_drawPixel(gfx, x0 + r, y0, color);
    GFX_drawPixel(gfx, x0 - r, y0, color);
    while (x < y) {
        if (f >= 0) {
            y--;
            ddF_y += 2;
            f += ddF_y;
        }
        x++;
        ddF_x += 2;
        f += ddF_x;
        GFX_drawPixel(gfx, x0 + x, y0 + y, color);
        GFX_drawPixel(gfx, x0 - x, y0 + y, color);
        GFX_drawPixel(gfx, x0 + x, y0 - y, color);
        GFX_drawPixel(gfx, x0 - x, y0 - y, color);
        GFX_drawPixel(gfx, x0 + y, y0 + x, color);
        GFX_drawPixel(gfx, x0 - y, y0 + x, color);
        GFX_drawPixel(gfx, x0 + y, y0 - x, color);
        GFX_drawPixel(gfx, x0 - y, y0 - x, color);
    }
}

static void test_circle_pixels(void)
{
    static const int16_t radii[] = {-2, 0, 1, 2, 3, 7, 20, 48};
    static const int16_t centers[][2] = {
        {20, 16}, {0, 0}, {-3, 12}, {44, 34}, {20, -6}, {20, 36}
    };
    static const int16_t page_heights[] = {32, 7};
    static const uint16_t colors[] = {GFX_BLACK, GFX_WHITE, GFX_RED};
    const unsigned rotations = GFX_FIXED_BWR_PANEL ? 1U : 4U;
    uint8_t expected[GFX_PAGE_BUFFER_SIZE];
    Adafruit_GFX gfx;

    for (unsigned three_color = 0; three_color < 2; three_color++) {
        for (unsigned rotation = 0; rotation < rotations; rotation++) {
            for (unsigned partial = 0; partial < 2; partial++) {
                for (unsigned height = 0; height < sizeof(page_heights) / sizeof(page_heights[0]); height++) {
                    if (three_color) {
                        GFX_begin_3c(&gfx, 40, 32, 2 * page_heights[height]);
                    } else {
                        GFX_begin(&gfx, 40, 32, page_heights[height]);
                    }
                    GFX_setRotation(&gfx, (GFX_Rotate)rotation);
                    if (partial) GFX_setWindow(&gfx, 8, 5, 24, 19);
                    else GFX_setWindow(&gfx, 0, 0, gfx._width, gfx._height);
                    GFX_firstPage(&gfx);
                    do {
                        for (unsigned r = 0; r < sizeof(radii) / sizeof(radii[0]); r++) {
                            for (unsigned center = 0; center < sizeof(centers) / sizeof(centers[0]); center++) {
                                for (unsigned color = 0; color < sizeof(colors) / sizeof(colors[0]); color++) {
                                    uint16_t background = colors[(color + 1U) % 3U];
                                    /* Include inactive bytes to detect writes outside this page. */
                                    memset(gfx.buffer, 0xa5, GFX_PAGE_BUFFER_SIZE);
                                    GFX_fillScreen(&gfx, background);
                                    reference_circle(&gfx, centers[center][0], centers[center][1],
                                                     radii[r], colors[color]);
                                    memcpy(expected, gfx.buffer, sizeof(expected));
                                    memset(gfx.buffer, 0xa5, GFX_PAGE_BUFFER_SIZE);
                                    GFX_fillScreen(&gfx, background);
                                    GFX_drawCircle(&gfx, centers[center][0], centers[center][1],
                                                   radii[r], colors[color]);
                                    assert(memcmp(expected, gfx.buffer, sizeof(expected)) == 0);
                                }
                            }
                        }
                    } while (GFX_nextPage(&gfx, NULL, NULL));
                    GFX_end(&gfx);
                }
            }
        }
    }
}

typedef struct {
    unsigned page;
    uint16_t x, y, w, h, rows;
    bool color;
} page_check_t;

static void check_page(void *ctx, uint8_t *black, uint8_t *color,
                       uint16_t x, uint16_t y, uint16_t w, uint16_t h)
{
    page_check_t *p = ctx;
    unsigned skip = p->page * p->rows;
    assert(black && (color != NULL) == p->color);
    assert(x == p->x && w == p->w && y == p->y + skip && skip < p->h);
    unsigned remaining = p->h - skip;
    assert(h == (remaining < p->rows ? remaining : p->rows));
    p->page++;
}

static void test_page_windows(void)
{
    Adafruit_GFX gfx;
    const unsigned modes = GFX_FIXED_BWR_PANEL ? 2U : 3U;
    for (unsigned mode = 0; mode < modes; ++mode) {
        const bool color = mode != 0;
        const uint8_t white = mode == 2 ? 0x55 : 0xff;
        if (mode == 2) GFX_begin_4c(&gfx, 40, 32, 10);
        else if (color) GFX_begin_3c(&gfx, 40, 32, 10);
        else GFX_begin(&gfx, 40, 32, 5);
        assert(gfx.page_height == 5);
        if (mode == 2) assert(gfx.buffer == gfx.color);
        page_check_t checks[] = {
            {0, 0, 0, 40, 32, 5, color},
            {0, 8, 7, 24, 13, 5, color},
            {0, 0, 0, 40, 0, 5, color},
#if !GFX_FIXED_BWR_PANEL
            /* Physical, byte-aligned windows for the same logical rectangle. */
            {0, 16, 11, 24, 16, 5, color},
            {0, 8, 12, 24, 13, 5, color},
            {0, 0, 5, 24, 16, 5, color},
#endif
        };
        for (unsigned i = 0; i < sizeof(checks) / sizeof(checks[0]); ++i) {
            page_check_t *p = &checks[i];
#if !GFX_FIXED_BWR_PANEL
            if (i >= 3) {
                GFX_setRotation(&gfx, (GFX_Rotate)(i - 2));
                GFX_setWindow(&gfx, 11, 7, 16, 13);
            }
#endif
            if (i == 1) GFX_setWindow(&gfx, 11, 7, 16, 13);
            if (i == 2) GFX_setWindow(&gfx, 0, 32, 40, 10);
            GFX_firstPage(&gfx);
            do {
                for (unsigned j = 0; j < (color ? 50U : 25U); ++j)
                    assert(gfx.buffer[j] == white);
                GFX_fillScreen(&gfx, mode == 1 ? GFX_RED : GFX_BLACK);
            } while (GFX_nextPage(&gfx, check_page, p));
            assert(p->page == (unsigned)(p->h + p->rows - 1) / p->rows);
        }
        GFX_end(&gfx);
    }
}

static void test_rounded_fill(void)
{
    Adafruit_GFX gfx;
    uint8_t expected[GFX_PAGE_BUFFER_SIZE];
    GFX_begin_3c(&gfx, 40, 32, 10);
    GFX_firstPage(&gfx);
    do {
        for (int radius = 0; radius <= 12; ++radius) {
            int r = radius > 9 ? 9 : radius;
            GFX_fillScreen(&gfx, GFX_WHITE);
            /* Reference draws the two halves separately, as before. */
            GFX_fillRect(&gfx, 3 + r, 4, 30 - 2 * r, 18, GFX_RED);
            GFX_fillCircleHelper(&gfx, 32 - r, 4 + r, r, 1, 17 - 2 * r, GFX_RED);
            GFX_fillCircleHelper(&gfx, 3 + r, 4 + r, r, 2, 17 - 2 * r, GFX_RED);
            memcpy(expected, gfx.buffer, sizeof(expected));
            GFX_fillScreen(&gfx, GFX_WHITE);
            GFX_fillRoundRect(&gfx, 3, 4, 30, 18, radius, GFX_RED);
            assert(!memcmp(expected, gfx.buffer, sizeof(expected)));
        }
    } while (GFX_nextPage(&gfx, NULL, NULL));
    GFX_end(&gfx);
}

static void test_utf8_prefixes(void)
{
    Adafruit_GFX gfx;
    GFX_begin(&gfx, 8, 1, 1);
    /* Match the old prefix table, including the legacy 5/6-byte forms.
     * Stop before drawing so this test needs no font. */
    for (unsigned b = 0xc0; b <= 0xff; ++b) {
        unsigned pending = b < 0xe0 ? 1 : b < 0xf0 ? 2 : b < 0xf8 ? 3 : b < 0xfc ? 4 : 5;
        static const unsigned masks[] = {0, 31, 15, 7, 3, 1};
        gfx.utf8_state = 0;
        GFX_print(&gfx, (char)b);
        assert(gfx.utf8_state == pending && gfx.encoding == (b & masks[pending]));
        while (pending > 1) {
            uint16_t next = (uint16_t)((gfx.encoding << 6) | 0x25);
            GFX_print(&gfx, (char)0xa5);
            --pending;
            assert(gfx.utf8_state == pending && gfx.encoding == next);
        }
    }
    GFX_end(&gfx);
}

int main(void)
{
    Adafruit_GFX gfx = {0};
    uint8_t expected[128];
    GFX_begin(&gfx, 32, 32, 32);
    GFX_firstPage(&gfx);
    GFX_fillScreen(&gfx, GFX_WHITE);
    u8g2_font_placeholder_t p = {12,12,0,-2,8,-2,10,-1,13};
    GFX_setMissingFont(&gfx, &p);
    gfx_text_bounds_t ink;
    int16_t left, advance;
    assert(GFX_getUTF8Extent(&gfx, "", &left, &advance) == 0);
    assert(left == 0 && advance == 0);
    assert(GFX_getUTF8Bounds(&gfx, " ", &ink));
    assert(ink.left == 0 && ink.right == 0);
    /* Trailing blank includes the cursor in layout, but paints no pixels. */
    assert(GFX_getUTF8Extent(&gfx, "X ", NULL, NULL) == 13);
    assert(!GFX_getUTF8Bounds(&gfx, "X ", &ink));
    assert(ink.right == 12 && ink.top == -8 && ink.bottom == 4);
    p.x_offset = -2;
    GFX_setMissingFont(&gfx, &p);
    const char *mixed = "X\xC2\xA3\xE4\xB8\xAD";
    assert(GFX_getUTF8Extent(&gfx, mixed, &left, &advance) == 36);
    assert(left == -2 && advance == 39);
    assert(!GFX_getUTF8Bounds(&gfx, mixed, &ink));
    assert(ink.left == -2 && ink.right == 36);
    p.x_offset = 0;
    GFX_setMissingFont(&gfx, &p);
    GFX_setTextColor(&gfx, GFX_BLACK, GFX_WHITE);
    GFX_setCursor(&gfx, 4, 12);
    GFX_puts(&gfx, "X");
    assert((gfx.buffer[9*4] & (0x80U >> 4)) == 0); /* Left edge. */
    assert((gfx.buffer[4*4+2] & (0x80U >> 4)) != 0); /* No spurious top edge. */

    GFX_fillScreen(&gfx, GFX_WHITE);
    memcpy(expected, gfx.buffer, sizeof(expected));
    GFX_drawFastHLine(&gfx, 4, 4, 0, GFX_BLACK);
    GFX_drawFastVLine(&gfx, 4, 4, 0, GFX_BLACK);
    GFX_drawFastHLine(&gfx, 4, 4, -3, GFX_BLACK);
    GFX_drawFastVLine(&gfx, 4, 4, -3, GFX_BLACK);
    GFX_fillRect(&gfx, INT16_MAX - 1, 0, 4, 8, GFX_BLACK);
    GFX_fillRect(&gfx, 0, INT16_MAX - 1, 8, 4, GFX_BLACK);
    assert(memcmp(expected, gfx.buffer, sizeof(expected)) == 0);
    GFX_drawLine(&gfx, -3, 4, 35, 4, GFX_BLACK);
    GFX_drawLine(&gfx, 9, -3, 9, 35, GFX_BLACK);
    memcpy(expected, gfx.buffer, sizeof(expected));
    GFX_fillScreen(&gfx, GFX_WHITE);
    GFX_drawFastHLine(&gfx, -3, 4, 39, GFX_BLACK);
    GFX_drawFastVLine(&gfx, 9, -3, 39, GFX_BLACK);
    assert(memcmp(expected, gfx.buffer, sizeof(expected)) == 0);
#if !GFX_FIXED_FONT_DIRECTION_0
    for (uint8_t dir = 0; dir < 4; ++dir) {
        GFX_fillScreen(&gfx, GFX_WHITE);
        gfx.u8g2.draw_hv_line(&gfx.u8g2, 16, 16, 5, dir, GFX_BLACK);
        memcpy(expected, gfx.buffer, sizeof(expected));
        GFX_fillScreen(&gfx, GFX_WHITE);
        if (dir & 1U) GFX_drawFastVLine(&gfx, 16, (dir & 2U) ? 12 : 16, 5, GFX_BLACK);
        else GFX_drawFastHLine(&gfx, (dir & 2U) ? 12 : 16, 16, 5, GFX_BLACK);
        assert(memcmp(expected, gfx.buffer, sizeof(expected)) == 0);
    }
#endif
    GFX_end(&gfx);
    test_pixel_planes();
    test_circle_pixels();
    test_page_windows();
    test_rounded_fill();
    test_utf8_prefixes();
    puts("PASS: all RGB565 mono/BWR pixel mappings, placeholder/line edges and circle pixel equivalence");
    return 0;
}
