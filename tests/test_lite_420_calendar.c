#include "GUI.h"
#include "calendar_annotations.h"
#include "fonts.h"
#include "lite_personal.h"
#include "Lunar.h"
#include "todo_items.h"
#include <assert.h>
#include <stdio.h>

enum { WIDTH = 400, HEIGHT = 300, STRIDE = WIDTH / 8 };

typedef struct {
    uint8_t black[HEIGHT][STRIDE];
    uint8_t red[HEIGHT][STRIDE];
    unsigned rows;
} frame_t;

static frame_t actual, expected, unmarked;
static bool monochrome;
static bool has_date = true, synced = true, show_annotation, downloaded_calendar, native_annotation;
static uint8_t annotation_position;
static uint8_t annotation_color = CALENDAR_ANNOTATION_COLOR_BLACK;
static uint8_t annotation_day = 15, omitted_holiday_day;
static const char *annotation_label = "NOTE";
static unsigned annotation_lookups;
static const uint8_t label_data[] = {
    16U, 0U, 'A', 'N', 'N', 'O', 1U, 16U, 0U, 0U, 0U, 0U, 0U, 0U, 0U, 0U, 0U, 0U,
    0x2d, 0x4e, /* 中: alternating solid and outline rows cover the full source cell. */
    0xff, 0xf8, 0x01, 0xff, 0xf8, 0x01, 0xff, 0xf8, 0x01,
    0xff, 0xf8, 0x01, 0xff, 0xf8, 0x01, 0xff, 0xf8, 0x01,
};
static const uint8_t native_label_data[52] = {
    16, 0, 'A', 'N', 'N', 'O', 1, 16, 0, 0, 1,
    [18] = 0x2d, [19] = 0x4e, [20] = 0x80, [51] = 1,
};
static const uint8_t calendar_2030[] = {
    0xee, 0x07, 0xee, 0x07, 0xa6, 0x1a, 0x9a, 0, 190, 166, 153, 0x54, 0x0b, 0x86, 0, 156, 162, 152,
};
static uint8_t todo_blob[2U + TODO_ITEMS_HEADER_SIZE + TODO_ITEMS_MAX_VISIBLE * TODO_ITEMS_RECORD_SIZE +
                         TODO_ITEMS_TIMING_TAIL_SIZE + 80U];
static uint16_t todo_size;

bool lite_time_valid(void) { return synced; }
bool lite_time_has_date(void) { return has_date; }
void app_feed_wdt(void) {}

const uint8_t *lite_store_view(uint8_t type, uint16_t *size, uint32_t *revision, uint32_t *crc)
{
    (void)revision;
    (void)crc;
    if (downloaded_calendar && type == LITE_CALENDAR_TYPE) {
        if (size) *size = sizeof(calendar_2030);
        return calendar_2030;
    }
    if (todo_size && type == LITE_TODO_TYPE) {
        if (size) *size = todo_size;
        return todo_blob;
    }
    if (!show_annotation || type != LITE_ANNO_TYPE) return NULL;
    if (native_annotation) {
        if (size) *size = sizeof(native_label_data);
        return native_label_data;
    }
    if (size) *size = sizeof(label_data);
    return label_data;
}

bool calendar_annotations_get(uint16_t year, uint8_t month, uint8_t day, calendar_annotation_t *anno)
{
    ++annotation_lookups;
    if (!show_annotation || year != 2026 || month != 8 || day != annotation_day) return false;
    *anno = (calendar_annotation_t){
        .present = true, .position = annotation_position, .color = annotation_color,
        .font_size = CALENDAR_ANNOTATION_FONT_SMALL,
    };
    size_t length = strlen(annotation_label);
    assert(length < sizeof(anno->label));
    memcpy(anno->label, annotation_label, length + 1);
    return true;
}

int lite_holiday_lookup(uint16_t year, uint8_t month, uint8_t day, bool *work)
{
    if (year != 2026 || month != 8) return -1;
    *work = day == 16;
    return (day == 15 || day == 16) && day != omitted_holiday_day;
}

static void capture(void *context, uint8_t *black, uint8_t *red,
                    uint16_t x, uint16_t y, uint16_t width, uint16_t height)
{
    frame_t *frame = context;
    assert(x == 0 && width == WIDTH && (red != NULL) == !monochrome &&
           y == frame->rows && y + height <= HEIGHT);
    memcpy(frame->black[y], black, height * STRIDE);
    if (red) memcpy(frame->red[y], red, height * STRIDE);
    frame->rows += height;
}

static bool ink(const uint8_t plane[HEIGHT][STRIDE], unsigned x, unsigned y)
{
    return !(plane[y][x / 8U] & (0x80U >> (x % 8U)));
}

static void render_expected_frame(void)
{
    Adafruit_GFX gfx;
    GFX_begin_3c(&gfx, WIDTH, HEIGHT, 0);
    GFX_firstPage(&gfx);
    expected.rows = 0;
    do {
        GFX_setCursor(&gfx, 10, 26);
        GFX_setFont(&gfx, u8g2_font_helvB18_tn);
        GFX_setTextColor(&gfx, GFX_RED, GFX_WHITE);
        GFX_puts(&gfx, "2026");
        GFX_setFont(&gfx, u8g2_font_wqy12_t_lunar);
        GFX_setTextColor(&gfx, GFX_BLACK, GFX_WHITE);
        GFX_puts(&gfx, "年");
        GFX_setFont(&gfx, u8g2_font_helvB18_tn);
        GFX_setTextColor(&gfx, GFX_RED, GFX_WHITE);
        GFX_puts(&gfx, "8");
        GFX_setFont(&gfx, u8g2_font_wqy12_t_lunar);
        GFX_setTextColor(&gfx, GFX_BLACK, GFX_WHITE);
        GFX_puts(&gfx, "月");
        GFX_setFont(&gfx, u8g2_font_wqy9_t_lunar);
        GFX_setCursor(&gfx, 390 - GFX_getUTF8Width(&gfx, "3.2V"), 15);
        GFX_puts(&gfx, "3.2V");
        GFX_setCursor(&gfx, 390 - GFX_getUTF8Width(&gfx, "EPD-042"), 28);
        GFX_puts(&gfx, "EPD-042");
        GFX_setFont(&gfx, u8g2_font_helvB14_tn);
        GFX_setTextColor(&gfx, GFX_RED, GFX_WHITE);
        GFX_setCursor(&gfx, 351 + (20 - GFX_getUTF8Width(&gfx, "1")) / 2, 83);
        GFX_puts(&gfx, "1");
        GFX_fillCircle(&gfx, 361, 156, 20, GFX_RED);
        GFX_fillCircle(&gfx, 378, 147, 8, GFX_WHITE);
        GFX_drawCircle(&gfx, 378, 147, 8, GFX_RED);
        GFX_setFont(&gfx, u8g2_font_wqy9_t_lunar);
        GFX_setFontMode(&gfx, 1);
        GFX_setCursor(&gfx, 373, 152);
        GFX_puts(&gfx, "休");
    } while (GFX_nextPage(&gfx, capture, &expected));
    GFX_end(&gfx);
}

static void render(unsigned year, unsigned month, unsigned day, unsigned week_start)
{
    tm_t date = {.tm_year = year, .tm_mon = month, .tm_mday = day};
    gui_data_t data = {
        .mode = MODE_CALENDAR, .color = monochrome ? 1 : 2, .width = WIDTH, .height = HEIGHT,
        .timestamp = transformTimeStruct(&date), .week_start = week_start,
        .voltage_mv = 3200, .ssid = "EPD-042",
    };
    actual.rows = 0;
    annotation_lookups = 0;
    DrawGUI(&data, capture, &actual);
    assert(GUI_RenderValid() && actual.rows == HEIGHT);
}

static void render_date_text_reference(int16_t day_y, int16_t caption_y)
{
    Adafruit_GFX gfx;
    struct Lunar_Date lunar;
    LUNAR_SolarToLunar(&lunar, 2026, 8, 15);
    const char *caption = LUNAR_DateName(lunar.Date);
    GFX_begin_3c(&gfx, WIDTH, HEIGHT, 0);
    GFX_firstPage(&gfx);
    expected.rows = 0;
    do {
        GFX_setFontMode(&gfx, 1);
        GFX_setTextColor(&gfx, GFX_BLACK, GFX_WHITE);
        GFX_setFont(&gfx, u8g2_font_helvB14_tn);
        GFX_setCursor(&gfx, 351 + (20 - GFX_getUTF8Width(&gfx, "15")) / 2, day_y);
        GFX_puts(&gfx, "15");
        GFX_setFont(&gfx, u8g2_font_wqy9_t_lunar);
        GFX_setCursor(&gfx, 351 + (20 - GFX_getUTF8Width(&gfx, caption)) / 2, caption_y);
        GFX_puts(&gfx, caption);
    } while (GFX_nextPage(&gfx, capture, &expected));
    GFX_end(&gfx);
}

static unsigned count_ink(const uint8_t plane[HEIGHT][STRIDE],
                          unsigned left, unsigned top, unsigned right, unsigned bottom)
{
    unsigned count = 0;
    for (unsigned y = top; y < bottom; ++y)
        for (unsigned x = left; x < right; ++x)
            count += ink(plane, x, y);
    return count;
}

static void assert_today_text(unsigned day_y, unsigned caption_y, unsigned digit_right)
{
    render_date_text_reference((int16_t)day_y, (int16_t)caption_y);
    assert(count_ink(expected.black, 351, day_y - 13, digit_right, day_y) > 20);
    for (unsigned y = day_y - 13; y < day_y; ++y)
        for (unsigned x = 351; x < digit_right; ++x)
            assert(ink(actual.red, x, y) != ink(expected.black, x, y));
    assert(count_ink(expected.black, 349, caption_y - 10, 374, caption_y + 1) > 10);
    for (unsigned y = caption_y - 10; y <= caption_y; ++y)
        for (unsigned x = 349; x < 374; ++x)
            assert(ink(actual.black, x, y) == ink(expected.black, x, y));
}

static uint8_t *todo_record(unsigned index)
{
    return todo_blob + 2U + TODO_ITEMS_HEADER_SIZE + index * TODO_ITEMS_RECORD_SIZE;
}

static void render_todo(uint32_t now)
{
    gui_data_t data = {
        .mode = MODE_TODO, .color = monochrome ? 1 : 2, .width = WIDTH, .height = HEIGHT, .timestamp = now,
    };
    actual.rows = 0;
    DrawGUI(&data, capture, &actual);
    assert(GUI_RenderValid() && actual.rows == HEIGHT);
}

static int title_scale(int value)
{
    return (4 * value + (value < 0 ? -1 : 1)) / 3;
}

static void assert_todo_title(const char *title)
{
    Adafruit_GFX gfx;
    GFX_begin_3c(&gfx, WIDTH, HEIGHT, 0);
    GFX_setFont(&gfx, u8g2_font_wqy9_t_lunar);
    GFX_setFontMode(&gfx, 1);
    GFX_setTextColor(&gfx, GFX_BLACK, GFX_WHITE);
    GFX_firstPage(&gfx);
    expected.rows = 0;
    do {
        for (unsigned i = 0; title[i]; ++i) GFX_drawGlyph(&gfx, 16U * i, 14, title[i]);
    } while (GFX_nextPage(&gfx, capture, &expected));
    GFX_end(&gfx);

    unsigned left = 10;
    for (unsigned i = 0; title[i]; ++i) {
        int advance = GFX_getGlyphAdvance(&gfx, title[i]);
        for (int dy = -12; dy < 3; ++dy) {
            for (int dx = 0; dx < advance; ++dx) {
                bool painted = ink(expected.black, 16U * i + dx, 14 + dy);
                for (int y = title_scale(dy); y < title_scale(dy + 1); ++y)
                    for (int x = title_scale(dx); x < title_scale(dx + 1); ++x)
                        assert(ink(actual.black, left + x, 19 + y) != painted);
            }
        }
        left += title_scale(advance);
    }
}

static void assert_todo_calendar_glyphs(void)
{
    Adafruit_GFX gfx;
    GFX_begin_3c(&gfx, WIDTH, HEIGHT, 0);
    GFX_setFont(&gfx, u8g2_font_wqy12_t_lunar);
    GFX_setFontMode(&gfx, 1);
    GFX_setTextColor(&gfx, GFX_BLACK, GFX_WHITE);
    GFX_firstPage(&gfx);
    expected.rows = 0;
    do {
        assert(GFX_drawGlyph(&gfx, 22, 46, 0x6708) == 17); /* 月 */
        assert(GFX_drawGlyph(&gfx, 39, 45, '7') == 9);
    } while (GFX_nextPage(&gfx, capture, &expected));
    GFX_end(&gfx);

    assert(count_ink(expected.black, 22, 32, 48, 48) > 10);
    for (unsigned y = 32; y < 48; ++y)
        for (unsigned x = 22; x < 48; ++x)
            assert(ink(actual.black, x, y) == ink(expected.black, x, y));
    assert(count_ink(actual.black, 48, 32, 64, 48) == 256); /* Missing 田 keeps its saved glyph. */
    assert(!ink(actual.black, 64, 32) && !ink(actual.black, 48, 48));
}

static void test_todo_font(void)
{
    synced = has_date = true;
    render_todo(210);
    assert_todo_title("TODO 0/0");
    assert(count_ink(actual.black, 152, 142, 248, 154) > 250); /* Scaled empty label. */

    unsigned inner = TODO_ITEMS_HEADER_SIZE + 8U * TODO_ITEMS_RECORD_SIZE + TODO_ITEMS_TIMING_TAIL_SIZE;
    todo_blob[0] = (uint8_t)inner;
    todo_blob[1] = inner >> 8;
    memcpy(todo_blob + 2, "TODO", 4);
    todo_blob[6] = TODO_ITEMS_TIMING_VERSION;
    todo_blob[7] = TODO_ITEMS_RECORD_SIZE;
    todo_blob[8] = 8;
    todo_blob[10] = 8;
    todo_blob[11] = 9;
    todo_blob[inner] = 1; /* One-minute retention. */
    uint8_t *glyph = todo_blob + 2U + inner;
    glyph[0] = 0x08;
    glyph[1] = 0x67; /* A deliberately different saved bitmap for native 月. */
    memset(glyph + 2, 0xff, 18);
    glyph += 20;
    glyph[0] = 0x30;
    glyph[1] = 0x75; /* U+7530, with a fully inked cell to check all pixel edges. */
    memset(glyph + 2, 0xff, 18);
    for (unsigned index = 0; index < 8; ++index) {
        uint8_t *record = todo_record(index);
        record[0] = index + 1;
        record[12] = TODO_ITEM_RESIDENT;
        record[13] = 3;
        memcpy(record + 14, "\xe7\x94\xb0", 3);
    }
    uint8_t *active = todo_record(1);
    active[4] = 205;
    active[8] = 250;
    active[12] = 0;
    uint8_t *last = todo_record(7);
    last[4] = 100;
    last[8] = 200;
    last[12] = 0;
    last[13] = TODO_ITEMS_TEXT_MAX;
    memset(last + 14, 'W', TODO_ITEMS_TEXT_MAX);
    todo_size = 2U + inner + 40U;
    assert(lite_personal_valid(LITE_TODO_TYPE, todo_blob, todo_size));

    render_todo(210);
    assert_todo_title("TODO 8/8");
    assert(count_ink(actual.black, 8, 35, 16, 43) == 64);
    assert(ink(actual.red, 8, 68) && ink(actual.red, 9, 69) && !ink(actual.red, 10, 70));
    monochrome = true;
    render_todo(210);
    assert(ink(actual.black, 8, 68) && ink(actual.black, 9, 69) && !ink(actual.black, 10, 70));
    monochrome = false;
    render_todo(210);
    for (unsigned index = 0; index < 7; ++index) {
        unsigned top = 32U + index * 33U;
        assert(count_ink(actual.black, 22, top, 38, top + 16) == 256);
        assert(!ink(actual.black, 38, top) && !ink(actual.black, 22, top + 16));
    }
    assert(count_ink(actual.black, 22, 265, 35, 269) > 0); /* The first line uses 11px W glyphs. */
    assert(count_ink(actual.black, 22, 269, 382, 270) == 360); /* First strike line. */
    assert(count_ink(actual.black, 22, 286, 382, 287) == 354); /* Wrapped line plus ellipsis. */
    assert(ink(actual.black, 355, 291) && ink(actual.black, 363, 291) && ink(actual.black, 371, 291));
    assert(!ink(actual.black, 390, 286) && !ink(actual.black, 22, 296));

    todo_blob[10] = 5;
    last[12] = TODO_ITEM_COMPLETED; /* Outside the five displayed rows. */
    memcpy(todo_record(0) + 13, last + 13, 1U + TODO_ITEMS_TEXT_MAX);
    render_todo(210);
    assert_todo_title("TODO 7/8");
    assert(count_ink(actual.black, 22, 68, 35, 79) > 0); /* Long first item wraps to its third line. */
    assert(count_ink(actual.black, 22, 80, 38, 84) == 0);
    assert(count_ink(actual.black, 22, 84, 38, 100) == 256); /* Second item starts in its own row. */

    uint8_t *first = todo_record(0);
    const char mixed[] = "\xe6\x9c\x88" "7" "\xe7\x94\xb0";
    first[13] = sizeof(mixed) - 1U;
    memcpy(first + 14, mixed, first[13]);
    assert(lite_personal_valid(LITE_TODO_TYPE, todo_blob, todo_size));
    render_todo(210);
    assert_todo_calendar_glyphs();
    puts("PASS: 400x300 TODO calendar font and saved glyph fallback, long titles, eight rows, phase markers and strikes");
}

static void test_uploaded_todo_font(void)
{
    const char text[] = "\xe6\x9c\x88" " A";
    const uint8_t font[] = {
        50, 0,                         /* Logical byte count. */
        ' ', 0, 0x85, 0, 0,            /* Blank space, advance 5. */
        '.', 0, 4, 0xc0, 0, 0x80,      /* One pixel at row 12. */
        'A', 0, 6, 0x30, 0x31, 0xff,    /* Ink at x=0, y=3, width=2, height=4. */
        0x08, 0x67, 16, 0, 0xfd,       /* 月, width=14, height=16, bit stream crosses blocks. */
        0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
        0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1,
    };
    const unsigned inner = TODO_ITEMS_HEADER_SIZE + TODO_ITEMS_RECORD_SIZE + TODO_ITEMS_TIMING_TAIL_SIZE;
    memset(todo_blob, 0, sizeof(todo_blob));
    todo_blob[0] = inner;
    memcpy(todo_blob + 2, "TODO", 4);
    todo_blob[6] = TODO_ITEMS_TIMING_VERSION;
    todo_blob[7] = TODO_ITEMS_RECORD_SIZE;
    todo_blob[8] = 1;
    todo_blob[10] = 5;
    todo_blob[11] = 9;
    uint8_t *record = todo_record(0);
    record[0] = 1;
    record[12] = TODO_ITEM_RESIDENT;
    record[13] = sizeof(text) - 1U;
    memcpy(record + 14, text, sizeof(text) - 1U);
    uint8_t *blocks = todo_blob + 2U + inner;
    for (unsigned i = 0; i < sizeof(font); ++i) blocks[i / 18U * 20U + 2U + i % 18U] = font[i];
    todo_size = 2U + inner + 60U;
    assert(lite_personal_valid(LITE_TODO_TYPE, todo_blob, todo_size));
    blocks[20] = 1;
    assert(!lite_personal_valid(LITE_TODO_TYPE, todo_blob, todo_size));
    blocks[20] = 0;
    assert(!lite_personal_valid(LITE_TODO_TYPE, todo_blob, todo_size - 20U));
    record[14] = 'Z'; record[13] = 1;
    assert(!lite_personal_valid(LITE_TODO_TYPE, todo_blob, todo_size));
    record[13] = sizeof(text) - 1U;
    memcpy(record + 14, text, sizeof(text) - 1U);
    render_todo(210);
    assert(ink(actual.black, 22, 32) && ink(actual.black, 35, 47));
    assert(count_ink(actual.black, 22, 32, 38, 48) == 2);  /* Uploaded 月 replaces the native font glyph. */
    assert(count_ink(actual.black, 38, 32, 43, 48) == 0);  /* The uploaded space advances by five. */
    assert(count_ink(actual.black, 43, 35, 45, 39) == 8);  /* Uploaded ASCII uses the same cell and baseline. */
    assert(count_ink(actual.black, 43, 32, 49, 48) == 8);
    puts("PASS: unified 16px upload, cross-block bits, missing-glyph rejection and stored ASCII/CJK pixels");
}

int main(void)
{
    render_date_text_reference(157, 170);
    monochrome = true;
    render(2026, 8, 15, 0);
    assert(ink(actual.black, 341, 156) && !ink(actual.black, 340, 156));
    for (unsigned y = 144; y < 157; ++y)
        for (unsigned x = 351; x < 370; ++x)
            assert(ink(actual.black, x, y) != ink(expected.black, x, y));
    monochrome = false;

    render(2026, 8, 15, 0);
    assert(annotation_lookups < 185); /* Cull dates well outside the current page. */
    render_expected_frame();
    for (unsigned y = 0; y < 32; ++y) {
        for (unsigned x = 0; x < 90; ++x) {
            assert(ink(actual.black, x, y) == ink(expected.black, x, y));
            assert(ink(actual.red, x, y) == ink(expected.red, x, y));
        }
        for (unsigned x = 335; x < WIDTH; ++x) {
            assert(ink(actual.black, x, y) == ink(expected.black, x, y));
            assert(ink(actual.red, x, y) == ink(expected.red, x, y));
        }
    }
    assert(count_ink(actual.black, 130, 0, 300, 32) > 20);
    assert(count_ink(expected.red, 350, 69, 370, 83) > 20);
    for (unsigned y = 69; y < 83; ++y)
        for (unsigned x = 350; x < 370; ++x)
            assert(ink(actual.red, x, y) == ink(expected.red, x, y));

    assert(ink(actual.red, 10, 32) && ink(actual.black, 64, 32));
    assert(ink(actual.red, 389, 55) && !ink(actual.red, 390, 55));
    assert(!ink(actual.red, 10, 31) && !ink(actual.red, 10, 56));
    for (unsigned x = 10; x < 388; ++x)
        assert(ink(actual.black, x, 101) == ((x - 10) % 6 == 0));
    for (unsigned y = 64; y < 286; ++y)
        assert(ink(actual.black, 64, y) == ((y - 64) % 6 == 0 || (y - 64) % 37 == 0));

    assert(ink(actual.red, 341, 156) && !ink(actual.red, 340, 156));
    assert(ink(actual.red, 361, 176) && !ink(actual.red, 361, 177));
    for (unsigned y = 139; y < 156; ++y)
        for (unsigned x = 374; x < 387; ++x)
            assert(ink(actual.red, x, y) == ink(expected.red, x, y));
    assert(count_ink(actual.red, 373, 140, 387, 154));
    assert(count_ink(actual.black, 49, 185, 61, 197) > 0);

    assert_today_text(157, 170, 370);
    unmarked = actual;

    show_annotation = true;
    annotation_label = "中中中";
    render(2026, 8, 15, 0);
    assert(ink(actual.red, 342, 145));
    assert(ink(actual.black, 336, 159) && ink(actual.black, 385, 174));
    render_date_text_reference(153, 170);
    for (unsigned y = 140; y < 153; ++y)
        for (unsigned x = 351; x < 370; ++x)
            assert(ink(actual.red, x, y) != ink(expected.black, x, y));
    for (unsigned y = 153; y < 159; ++y)
        for (unsigned x = 351; x < 370; ++x)
            assert(ink(actual.red, x, y) && !ink(actual.black, x, y));
    annotation_position = CALENDAR_ANNOTATION_POS_CORNER;
    render(2026, 8, 15, 0);
    assert(ink(actual.black, 371, 139) && ink(actual.black, 386, 154));
    assert(!ink(unmarked.red, 342, 145) && ink(actual.red, 342, 145));
    assert(ink(actual.red, 339, 145) && ink(actual.red, 345, 145));
    assert(ink(actual.red, 361, 176));
    expected = actual;
    omitted_holiday_day = 15;
    render(2026, 8, 15, 0);
    assert(memcmp(&actual, &expected, sizeof(actual)) == 0);
    omitted_holiday_day = 0;
    assert_today_text(157, 170, 370);
    for (unsigned y = 0; y < HEIGHT; ++y)
        for (unsigned x = 0; x < WIDTH; ++x) {
            if (x >= 366 && x < 388 && y >= 135 && y < 161) continue;
            if (x >= 338 && x <= 346 && y >= 141 && y <= 149) continue;
            assert(ink(actual.black, x, y) == ink(unmarked.black, x, y));
            assert(ink(actual.red, x, y) == ink(unmarked.red, x, y));
        }
    expected = actual;
    annotation_label = "中";
    render(2026, 8, 15, 0);
    assert(memcmp(&actual, &expected, sizeof(actual)) == 0);
    native_annotation = true;
    render(2026, 8, 15, 0);
    assert(ink(actual.black, 371, 139) && ink(actual.black, 386, 154));
    assert(count_ink(actual.black, 371, 139, 387, 155) == 2);
    assert_today_text(157, 170, 370);
    native_annotation = false;
    annotation_label = "";
    render(2026, 8, 15, 0);
    assert(ink(actual.red, 342, 145));
    assert_today_text(157, 170, 370);

    annotation_label = "NOTE";
    annotation_day = 16;
    render(2026, 8, 15, 0);
    expected = actual;
    omitted_holiday_day = 16;
    render(2026, 8, 15, 0);
    assert(memcmp(&actual, &expected, sizeof(actual)) == 0);
    omitted_holiday_day = 0;

    annotation_color = CALENDAR_ANNOTATION_COLOR_WHITE;
    render(2026, 8, 15, 0);
    unsigned white_strokes = 0, dark_backdrop = 0;
    for (unsigned y = 176; y < 188; ++y) {
        for (unsigned x = 14; x < 61; ++x) {
            if (ink(expected.black, x, y)) {
                assert(!ink(actual.black, x, y) && !ink(actual.red, x, y));
                ++white_strokes;
            } else if (ink(actual.black, x, y)) {
                ++dark_backdrop;
            }
        }
    }
    assert(white_strokes > 0 && dark_backdrop > 20);

    annotation_day = 15;
    annotation_color = CALENDAR_ANNOTATION_COLOR_BLACK;
    render(2026, 8, 15, 0);
    expected = actual;
    annotation_color = CALENDAR_ANNOTATION_COLOR_RED;
    render(2026, 8, 15, 0);
    unsigned red_strokes = 0;
    for (unsigned y = 139; y < 156; ++y) {
        for (unsigned x = 373; x < 387; ++x) {
            if (ink(expected.black, x, y)) {
                assert(ink(actual.red, x, y));
                ++red_strokes;
            }
        }
    }
    assert(red_strokes > 0);

    show_annotation = false;
    render(2026, 8, 15, 0);
    assert(count_ink(actual.black, 49, 185, 61, 197) > 0);

    render(2026, 8, 15, 1);
    assert(ink(actual.black, 10, 32) && ink(actual.red, 389, 55) && ink(actual.red, 300, 55));
    render(2028, 2, 29, 0);
    assert(count_ink(actual.black, 130, 0, 300, 32) > 0);
    render(2030, 2, 28, 0);
    assert(count_ink(actual.black, 130, 0, 300, 32) == 0);
    downloaded_calendar = true;
    render(2030, 2, 28, 0);
    assert(count_ink(actual.black, 130, 0, 300, 32) > 20);
    has_date = synced = false;
    render(1970, 1, 1, 0); /* A cold boot has a zero timestamp. */
    assert(ink(actual.red, 10, 32));
    assert(count_ink(actual.red, 10, 0, 110, 32) > 0);
    assert(count_ink(actual.black, 0, 176, WIDTH, HEIGHT) > 0);
    assert(ink(actual.black, 70, 130));
    assert(count_ink(actual.red, 75, 131, 325, 150) > 0);
    assert(count_ink(actual.black, 75, 151, 325, 169) > 0);
    has_date = true;
    render(2026, 8, 15, 0);
    assert(count_ink(actual.black, 0, 176, WIDTH, HEIGHT) > 0);
    assert(ink(actual.black, 70, 130));
    render_todo(0);
    assert(ink(actual.black, 0, 0) && ink(actual.black, 70, 130));
    synced = true;
    render_todo(0);
    assert(ink(actual.black, 0, 0) && !ink(actual.black, 70, 130));
    puts("PASS: 400x300 legacy calendar font pixels, header without battery, dashed grid, today, holidays and annotations");
    test_todo_font();
    test_uploaded_todo_font();
}
