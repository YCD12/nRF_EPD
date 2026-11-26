#include "GUI.h"
#include "calendar_annotations.h"
#include "fonts.h"
#include "lite_personal.h"
#include "Lunar.h"
#include <assert.h>
#include <stdio.h>

enum { WIDTH = 400, HEIGHT = 300, STRIDE = WIDTH / 8 };

typedef struct {
    uint8_t black[HEIGHT][STRIDE];
    uint8_t red[HEIGHT][STRIDE];
    unsigned rows;
} frame_t;

static frame_t actual, expected;
static bool has_date = true, synced = true, show_annotation, downloaded_calendar;
static uint8_t annotation_position;
static uint8_t annotation_color = CALENDAR_ANNOTATION_COLOR_BLACK;
static uint8_t annotation_day = 15, omitted_holiday_day;
static const char *annotation_label = "NOTE";
static unsigned annotation_lookups;
static const uint8_t label_data[] = {
    16U, 0U, 'A', 'N', 'N', 'O', 1U, 16U, 0U, 0U, 0U, 0U, 0U, 0U, 0U, 0U, 0U, 0U,
};
static const uint8_t calendar_2030[] = {
    0xee, 0x07, 0xee, 0x07, 0xa6, 0x1a, 0x9a, 0, 190, 166, 153, 0x54, 0x0b, 0x86, 0, 156, 162, 152,
};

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
    if (!show_annotation || type != LITE_ANNO_TYPE) return NULL;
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
    assert(x == 0 && width == WIDTH && red && y == frame->rows && y + height <= HEIGHT);
    memcpy(frame->black[y], black, height * STRIDE);
    memcpy(frame->red[y], red, height * STRIDE);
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
    GFX_setCursor(&gfx, 351 + (20 - GFX_getUTF8Width(&gfx, "1")) / 2, 90);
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
        .mode = MODE_CALENDAR, .color = 2, .width = WIDTH, .height = HEIGHT,
        .timestamp = transformTimeStruct(&date), .week_start = week_start,
        .voltage_mv = 3200, .ssid = "EPD-042",
    };
    actual.rows = 0;
    annotation_lookups = 0;
    DrawGUI(&data, capture, &actual);
    assert(GUI_RenderValid() && actual.rows == HEIGHT);
}

static void render_corner_text_reference(void)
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
        GFX_setCursor(&gfx, 351 + (20 - GFX_getUTF8Width(&gfx, "15")) / 2, 164);
        GFX_puts(&gfx, "15");
        GFX_setFont(&gfx, u8g2_font_wqy9_t_lunar);
        GFX_setCursor(&gfx, 351 + (20 - GFX_getUTF8Width(&gfx, caption)) / 2, 174);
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

int main(void)
{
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
    assert(count_ink(expected.red, 350, 76, 370, 90) > 20);
    for (unsigned y = 76; y < 90; ++y)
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

    bool date_red[13][21];
    for (unsigned y = 151; y < 164; ++y)
        for (unsigned x = 351; x < 372; ++x)
            date_red[y - 151][x - 351] = ink(actual.red, x, y);

    show_annotation = true;
    render(2026, 8, 15, 0);
    assert(ink(actual.red, 342, 145));
    annotation_position = CALENDAR_ANNOTATION_POS_CORNER;
    render(2026, 8, 15, 0);
    assert(count_ink(actual.black, 340, 139, 384, 151) > 0);
    assert(ink(actual.red, 361, 176));
    expected = actual;
    omitted_holiday_day = 15;
    render(2026, 8, 15, 0);
    assert(memcmp(&actual, &expected, sizeof(actual)) == 0);
    omitted_holiday_day = 0;
    render_corner_text_reference();
    assert(count_ink(expected.black, 351, 151, 372, 164) > 20);
    for (unsigned y = 151; y < 164; ++y)
        for (unsigned x = 351; x < 372; ++x) {
            assert(ink(actual.red, x, y) != ink(expected.black, x, y));
            assert(ink(actual.red, x, y) == date_red[y - 151][x - 351]);
        }
    assert(count_ink(expected.black, 349, 164, 374, 175) > 10);
    for (unsigned y = 164; y < 175; ++y)
        for (unsigned x = 349; x < 374; ++x)
            assert(ink(actual.black, x, y) == ink(expected.black, x, y));
    annotation_label = "WWWWWWWWW";
    render(2026, 8, 15, 0);
    assert(ink(actual.red, 342, 145));
    expected = actual;
    annotation_label = "";
    render(2026, 8, 15, 0);
    assert(memcmp(&actual, &expected, sizeof(actual)) == 0);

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
    assert(white_strokes > 20 && dark_backdrop > 20);

    annotation_day = 15;
    annotation_color = CALENDAR_ANNOTATION_COLOR_BLACK;
    render(2026, 8, 15, 0);
    expected = actual;
    annotation_color = CALENDAR_ANNOTATION_COLOR_RED;
    render(2026, 8, 15, 0);
    unsigned red_strokes = 0, light_backdrop = 0;
    for (unsigned y = 139; y < 151; ++y) {
        for (unsigned x = 340; x < 384; ++x) {
            if (ink(expected.black, x, y)) {
                assert(ink(actual.red, x, y));
                ++red_strokes;
            } else if (ink(expected.red, x, y) && !ink(actual.red, x, y)) {
                ++light_backdrop;
            }
        }
    }
    assert(red_strokes > 20 && light_backdrop > 20);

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
    render(2026, 8, 15, 0);
    assert(!ink(actual.red, 10, 32));
    assert(count_ink(actual.black, 0, 124, WIDTH, 178) > 0);
    assert(count_ink(actual.red, 0, 124, WIDTH, 178) > 0);
    puts("PASS: 400x300 legacy calendar font pixels, header without battery, dashed grid, today, holidays and annotations");
}
