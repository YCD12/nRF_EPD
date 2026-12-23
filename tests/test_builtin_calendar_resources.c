/* The lite generated CAL1 blob + fixed UI table must satisfy the real
 * firmware calendar parser and Lunar conversion without external flash. */
#include "calendar_resources.h"
#include "Lunar.h"
#include "builtin_calendar_resources.h"
#include "resource_layout.h"
#include "resource_store.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

rs_result_t resource_store_ensure_mounted(void) { return RS_OK; }
rs_result_t resource_store_open(uint16_t id, uint32_t *length)
{
    if (id != RS_PART_CALENDAR_RESOURCES || !length) return RS_NOT_FOUND;
    *length = BUILTIN_CALENDAR_CAL1_BYTES;
    return RS_OK;
}
rs_result_t resource_store_read(uint16_t id, uint32_t offset, void *data, size_t length)
{
    if (id != RS_PART_CALENDAR_RESOURCES || !data ||
        offset > BUILTIN_CALENDAR_CAL1_BYTES ||
        length > BUILTIN_CALENDAR_CAL1_BYTES - offset) return RS_INVALID;
    memcpy(data, builtin_calendar_cal1_blob + offset, length);
    return RS_OK;
}
uint32_t resource_get_u32(const uint8_t *p)
{
    return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

static const ui_component_t *component_by_id(uint8_t id)
{
    for (unsigned i = 0; i < BUILTIN_CALENDAR_COMPONENT_COUNT; i++)
        if (builtin_calendar_components[i].id == id) return &builtin_calendar_components[i];
    return NULL;
}

int main(void)
{
    /* CAL1 header must match the generated macros and the lite window. */
    assert(BUILTIN_CALENDAR_CAL1_BYTES == 1447U);
    uint32_t magic; uint16_t version, sections, year_min, year_max, holiday_year, reserved;
    memcpy(&magic, builtin_calendar_cal1_blob, 4);
    memcpy(&version, builtin_calendar_cal1_blob + 4, 2);
    memcpy(&sections, builtin_calendar_cal1_blob + 6, 2);
    memcpy(&year_min, builtin_calendar_cal1_blob + 8, 2);
    memcpy(&year_max, builtin_calendar_cal1_blob + 10, 2);
    memcpy(&holiday_year, builtin_calendar_cal1_blob + 12, 2);
    memcpy(&reserved, builtin_calendar_cal1_blob + 14, 2);
    assert(magic == 0x314C4143UL && version == 1 && sections == 16 && reserved == 0);
    assert(year_min == 2026 && year_max == 2029 && holiday_year == 2026);
    assert(year_min == BUILTIN_CALENDAR_YEAR_MIN && year_max == BUILTIN_CALENDAR_YEAR_MAX);
    assert(holiday_year == BUILTIN_CALENDAR_HOLIDAY_YEAR);

    /* The firmware parser must accept the generated blob as partition 5. */
    calendar_resources_host_reset();
    assert(calendar_resources_init());
    assert(calendar_resources_year_min() == 2026);
    assert(calendar_resources_year_max() == 2029);
    assert(calendar_resources_holiday_year() == 2026);

    struct Lunar_Date lunar;
    LUNAR_SolarToLunar(&lunar, 2026, 2, 17);
    assert(lunar.Year == 2026 && lunar.Month == 1 && lunar.Date == 1);
    LUNAR_SolarToLunar(&lunar, 2027, 2, 6);
    assert(lunar.Year == 2027 && lunar.Month == 1 && lunar.Date == 1);
    LUNAR_SolarToLunar(&lunar, 2029, 2, 13);
    assert(lunar.Year == 2029 && lunar.Month == 1 && lunar.Date == 1);
    uint8_t jq = 0;
    assert(GetJieQi(2026, 2, 1, &jq) && jq == 4);
    bool work = false;
    /* 2026-01-01 default table row 0x0101: holiday (work flag 0). */
    assert(calendar_resource_holiday(2026, 1, 1, &work) && !work);

    assert(component_by_id(2)->kind == UI_KIND_WEEK);
    const ui_component_t *header = component_by_id(1);
    char template[UI_TEXT_BYTES];
    memset(template, 0xA5, sizeof(template));
    assert(builtin_calendar_ui_text(header, 0, template, sizeof(template)));
    assert(!memcmp(template, builtin_calendar_ui_data + header->text_offset, header->text_length));
    assert(!builtin_calendar_ui_text(header, 0, template, header->text_length - 1U));
    const ui_component_t *grid = component_by_id(3);
    assert(builtin_calendar_ui_text(grid, 1, template, sizeof(template)) && !strcmp(template, "休"));
    for (unsigned i = 0; i < BUILTIN_CALENDAR_COMPONENT_COUNT; ++i)
        assert(!(builtin_calendar_components[i].flags & UI_FLAG_SYNC_ONLY));
    assert(!strcmp(BUILTIN_CALENDAR_SYNC_URL, "https://ycd12.github.io/EPD-nRF5_DYC/"));
    puts("builtin calendar resources: CAL1 2026..2029 parse/lunar/jieqi and Lite UI table OK");
    return 0;
}
