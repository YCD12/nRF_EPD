/* Exercise production rendering, fonts and generated CAL1, including labels
 * whose literal suffixes must disappear when lunar data is unavailable. */
#include "../GUI/GUI.c"
#include "builtin_calendar_resources.h"
#include "lite_store.h"
#include <assert.h>
#include <stdio.h>
static unsigned header_ink, lunar_ink;
static bool synced=true;
static bool downloaded_calendar;
static const uint8_t calendar_2030[] = {
    0xee, 0x07, 0xee, 0x07, 0xa6, 0x1a, 0x9a, 0, 190, 166, 153, 0x54, 0x0b, 0x86, 0, 156, 162, 152,
};
static uint32_t pixels=2166136261U;
bool lite_time_valid(void) { return synced; }
bool lite_time_has_date(void) { return true; }
const uint8_t *lite_store_view(uint8_t type, uint16_t *size, uint32_t *revision, uint32_t *crc) {
    (void)revision; (void)crc;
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
}
