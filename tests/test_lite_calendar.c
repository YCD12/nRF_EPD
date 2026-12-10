/* Exercise production rendering, fonts and generated CAL1, including labels
 * whose literal suffixes must disappear when lunar data is unavailable. */
#include "../GUI/GUI.c"
#include "builtin_calendar_resources.h"
#include "lite_store.h"
#include <assert.h>
#include <stdio.h>
static unsigned header_ink, lunar_ink;
static bool has_date = true, synced = true;
static bool downloaded_calendar;
static bool annotation_saved;
static bool corner_dot_red;
static const uint8_t annotation_data[] = {
    32, 0, 'A', 'N', 'N', 'O', 1, 16, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0xea, 0x07, 1, 26, 0x21, 3, 0xe4, 0xb8, 0xad, 0, 0, 0, 0, 0, 0, 0,
    0x2d, 0x4e, 0xff, 0x0f, 0xf0, 0, 0x60, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
};
static const uint8_t calendar_2030[] = {
    0xee, 0x07, 0xee, 0x07, 0xa6, 0x1a, 0x9a, 0, 190, 166, 153, 0x54, 0x0b, 0x86, 0, 156, 162, 152,
};
static uint8_t todo_data[2U + TODO_ITEMS_HEADER_SIZE + 3U * TODO_ITEMS_RECORD_SIZE + TODO_ITEMS_TIMING_TAIL_SIZE];
static bool todo_saved;
static uint32_t pixels=2166136261U;
bool lite_time_valid(void) { return synced; }
bool lite_time_has_date(void) { return has_date; }
const uint8_t *lite_store_view(uint8_t type, uint16_t *size, uint32_t *revision, uint32_t *crc) {
    (void)revision; (void)crc;
    if (annotation_saved && type == LITE_ANNO_TYPE) {
        if (size) *size = sizeof(annotation_data);
        return annotation_data;
    }
    if (todo_saved && type == LITE_TODO_TYPE) {
        if (size) *size = sizeof(todo_data);
        return todo_data;
    }
    if (!downloaded_calendar || type != LITE_CALENDAR_TYPE) return NULL;
    *size = sizeof(calendar_2030);
    return calendar_2030;
}
int lite_holiday_lookup(uint16_t y,uint8_t m,uint8_t d,bool *w) {
    (void)y;(void)m;(void)d;(void)w;return -1;
}
void app_feed_wdt(void) {}
static void capture(void *ctx,uint8_t *black,uint8_t *color,
                    uint16_t x,uint16_t y,uint16_t w,uint16_t h) {
    (void)ctx;
    for(unsigned i=0;i<((w+7)/8)*h;i++) {
        pixels=(pixels^black[i])*16777619U;
        if(color) pixels=(pixels^color[i])*16777619U;
    }
    /* January 26, 2026 is in column 1, row 4 with the default week start. */
    const unsigned dot_x = 10 + 111 + 8, dot_y = 84 + 4 * 77 + 7;
    if (color && y <= dot_y && y + h > dot_y)
        corner_dot_red = !(color[(dot_y - y) * ((w + 7) / 8) + dot_x / 8] & (0x80U >> (dot_x % 8)));
    for (unsigned row=0;row<h && y+row<40;row++) {
        for (unsigned col=0;col<w;col++) {
            unsigned bit=0x80U>>(col%8), pos=row*((w+7)/8)+col/8;
            bool ink=!(black[pos]&bit) || (color && !(color[pos]&bit));
            if(x+col>=10 && x+col<225) header_ink+=ink;
            if(x+col>=230 && x+col<590) lunar_ink+=ink;
        }
    }
}
static void render(unsigned year,bool covered) {
    tm_t tm={.tm_year=year,.tm_mon=1,.tm_mday=26};
    gui_data_t data={.mode=MODE_CALENDAR,.color=2,.width=800,.height=480,
                     .timestamp=transformTimeStruct(&tm),.voltage_mv=3000};
    header_ink=lunar_ink=0;DrawGUI(&data,capture,NULL);
    assert(GUI_RenderValid() && header_ink);
    assert(covered ? lunar_ink>0 : lunar_ink==0);
}

typedef struct {
    bool calendar_header, calendar_grid, weekday_red, todo_header, sync_border, sync_title;
} sync_frame_t;

static void capture_sync_frame(void *ctx, uint8_t *black, uint8_t *red,
                               uint16_t x, uint16_t y, uint16_t w, uint16_t h)
{
    assert(x == 0 && w == 800 && red);
    sync_frame_t *frame = ctx;
    for (unsigned row = 0; row < h; ++row) {
        unsigned line = y + row, offset = row * (w / 8U);
        if (line == 0) frame->todo_header = !(black[offset] & 0x80U);
        if (line >= 8 && line < 40)
            for (unsigned col = 2; col < 25; ++col)
                frame->calendar_header |= (black[offset + col] & red[offset + col]) != 0xffU;
        if (line >= 300)
            for (unsigned col = 2; col < w / 8U - 2; ++col)
                frame->calendar_grid |= black[offset + col] != 0xffU;
        if (line == 44) frame->weekday_red = !(red[offset + 1] & 0x20U);
        if (line == 220) frame->sync_border = !(black[offset + 33] & 0x02U);
        if (line > 220 && line < 237)
            for (unsigned col = 46; col < 54; ++col)
                frame->sync_title |= red[offset + col] != 0xffU;
    }
}

static void test_sync_overlay(void)
{
    gui_data_t data = {.mode=MODE_CALENDAR,.color=2,.width=800,.height=480};
    sync_frame_t frame = {0};
    has_date = synced = false;
    DrawGUI(&data, capture_sync_frame, &frame);
    assert(GUI_RenderValid() && frame.calendar_header && frame.calendar_grid);
    assert(frame.weekday_red && frame.sync_border && frame.sync_title);

    tm_t date = {.tm_year=2027,.tm_mon=2,.tm_mday=7};
    data.timestamp = transformTimeStruct(&date);
    has_date = synced = true;
    frame = (sync_frame_t){0};
    DrawGUI(&data, capture_sync_frame, &frame);
    assert(GUI_RenderValid() && frame.calendar_header && frame.calendar_grid);
    assert(!frame.sync_border && !frame.sync_title);

    data.mode = MODE_TODO;
    has_date = synced = false;
    frame = (sync_frame_t){0};
    DrawGUI(&data, capture_sync_frame, &frame);
    assert(GUI_RenderValid() && frame.todo_header && frame.sync_border && frame.sync_title);

    has_date = synced = true;
    frame = (sync_frame_t){0};
    DrawGUI(&data, capture_sync_frame, &frame);
    assert(GUI_RenderValid() && frame.todo_header && !frame.sync_border && !frame.sync_title);
}

static void capture_todo_header(void *ctx, uint8_t *black, uint8_t *red,
                                uint16_t x, uint16_t y, uint16_t w, uint16_t h)
{
    (void)red;
    assert(x == 0 && w == 800);
    uint8_t (*rows)[12] = ctx;
    for (unsigned row = 0; row < h && y + row < 26; ++row)
        memcpy(rows[y + row], black + row * (w / 8), sizeof(rows[0]));
}

static void assert_todo_header(const char *title)
{
    uint8_t actual[26][12], expected[26][12];
    gui_data_t data = {.mode=MODE_TODO,.color=2,.width=800,.height=480,.timestamp=100};
    DrawGUI(&data, capture_todo_header, actual);
    assert(GUI_RenderValid());
    Adafruit_GFX gfx;
    GFX_begin_3c(&gfx, 800, 480, 0);
    GFX_setFont(&gfx, u8g2_font_wqy9_t_lunar);
    GFX_setFontMode(&gfx, 1);
    GFX_setTextColor(&gfx, GFX_WHITE, GFX_BLACK);
    GFX_firstPage(&gfx);
    do {
        GFX_fillRect(&gfx, 0, 0, 800, 26, GFX_BLACK);
        GFX_drawUTF8(&gfx, 10, 17, title);
    } while (GFX_nextPage(&gfx, capture_todo_header, expected));
    GFX_end(&gfx);
    assert(memcmp(actual, expected, sizeof(actual)) == 0);
}

static void test_todo_counts(void)
{
    assert_todo_header("TODO 0/0");
    unsigned length = sizeof(todo_data) - 2U;
    todo_data[0] = (uint8_t)length;
    todo_data[1] = length >> 8;
    memcpy(todo_data + 2, "TODO", 4);
    todo_data[6] = TODO_ITEMS_TIMING_VERSION;
    todo_data[7] = TODO_ITEMS_RECORD_SIZE;
    todo_data[8] = 3;
    todo_data[10] = 1;
    todo_data[11] = 9;
    uint8_t *records = todo_data + 2 + TODO_ITEMS_HEADER_SIZE;
    for (unsigned index = 0; index < 3; ++index) {
        uint8_t *record = records + index * TODO_ITEMS_RECORD_SIZE;
        record[0] = index + 1U;
        record[13] = 1;
        record[14] = 'A' + index;
    }
    records[4] = 200; records[8] = 240; /* Future. */
    records[TODO_ITEMS_RECORD_SIZE + 8] = 20; /* Expired. */
    records[2U * TODO_ITEMS_RECORD_SIZE + 12] = TODO_ITEM_PERMANENT | TODO_ITEM_COMPLETED;
    assert(lite_personal_valid(LITE_TODO_TYPE, todo_data, sizeof(todo_data)));
    todo_saved = true;
    assert_todo_header("TODO 2/3");
    puts("PASS: 800x480 TODO title counts saved items outside the visible window");
}

int main(void) {
    /* Compact index/data must be byte-identical to the validated CAL1 source. */
    for(unsigned section=1;section<=BUILTIN_CALENDAR_SECTION_COUNT;section++) {
        const uint8_t *raw=builtin_calendar_cal1_blob+16+(section-1)*16;
        const builtin_calendar_section_t *s=&builtin_calendar_sections[section-1];
        assert(s->offset==resource_get_u32(raw+8)-272);
        assert(s->item_size==(unsigned)(raw[2]|raw[3]<<8));
        assert(s->count==(unsigned)(raw[4]|raw[5]<<8));
        uint8_t value[12];
        for(unsigned i=0;i<s->count;i++) {
            assert(calendar_resource_read(section,i,value,s->item_size));
            assert(!memcmp(value,builtin_calendar_cal1_blob+resource_get_u32(raw+8)+i*s->item_size,s->item_size));
        }
        assert(!calendar_resource_read(section,s->count,value,s->item_size));
        assert(!calendar_resource_read(section,0,value,s->item_size+1));
        assert(!calendar_resource_read(section,0,NULL,s->item_size));
    }
    uint8_t invalid[12];
    assert(!calendar_resource_read(0,0,invalid,1));
    assert(!calendar_resource_read(CAL_RES_SECTION_COUNT,0,invalid,1));
    struct Lunar_Date lunar;
    uint8_t jq, days;
    for(unsigned year=2025;year<=2030;year+=5) {
        LUNAR_SolarToLunar(&lunar,year,1,26);
        assert(!lunar.Year && !lunar.Month && !lunar.Date && !lunar.IsLeap);
        assert(!GetJieQi(year,1,26,&jq));
        assert(GetJieQiStr(year,1,26,&days)==0xFF);
        char festival[10];assert(!GetFestival(year,1,26,0,&lunar,festival));
        render(year,false);
    }
    LUNAR_SolarToLunar(&lunar,2026,1,26);
    assert(lunar.Year==2025 && lunar.Month && lunar.Date); /* valid previous lunar year */
    for (unsigned year = 2026; year <= 2029; ++year) render(year,true);
    /* Do not use January of the same year for a December countdown. */
    assert(GetJieQiStr(2026,12,31,&days)==24 && days>0);
    assert(GetJieQiStr(2028,12,31,&days)==24 && days>0);
    assert(GetJieQiStr(2029,12,31,&days)==0xFF);
    downloaded_calendar = true;
    render(2030, true);
    assert(GetJieQiStr(2029,12,31,&days)==24 && days>0);
    assert(GetJieQi(2030,4,5,&jq) && jq==5);
    downloaded_calendar = false;
    /* All calendar months, both SYNC states and week-start variants. */
    for(unsigned y=2026;y<=2029;y++) for(unsigned m=0;m<12;m++) {
        /* transformTimeStruct expects absolute year and one-based month. */
        tm_t tm={.tm_year=y,.tm_mon=m+1,.tm_mday=15};
        gui_data_t data={.mode=MODE_CALENDAR,.color=2,.width=800,.height=480,
            .timestamp=transformTimeStruct(&tm),.voltage_mv=2970,.week_start=m%7};
        tm_t check; transformTime(data.timestamp,&check);
        assert(check.tm_year+YEAR0==y && check.tm_mon==m && check.tm_mday==15);
        strcpy(data.ssid,"EPD-1234");
        for(unsigned state=0;state<2;state++) {
            synced=state; DrawGUI(&data,capture,NULL); assert(GUI_RenderValid());
        }
    }
    printf("PIXELS=%08lx\n",(unsigned long)pixels);
    puts("PASS: compact CAL1 index/data/bounds, Gregorian-only rendering, valid lunar year and year-end terms");
    pixels = 0;
    render(2026, true);
    const uint32_t unmarked_pixels = pixels;
    assert(!corner_dot_red);
    pixels = 0;
    annotation_saved = true;
    render(2026, true);
    assert(pixels != unmarked_pixels && corner_dot_red);
    puts("PASS: 800x480 calendar renders a saved Chinese corner glyph and its red dot");
    test_sync_overlay();
    test_todo_counts();
}
