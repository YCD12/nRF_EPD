#include "calendar_resources.h"
#include "resource_layout.h"
#include "resource_store.h"
#include <string.h>
#include "epd_features.h"
#if EPD_IS_LITE
#include "lite_holiday.h"
#include "lite_store.h"
#include "Lunar.h"
#endif

#define CAL_MAGIC 0x314C4143UL /* CAL1 */
#define CAL_VERSION 1U
#define CAL_HEADER_SIZE 16U
#define CAL_ENTRY_SIZE 16U
#define CAL_SECTIONS 16U

#if EPD_IS_LITE
#include "builtin_calendar_resources.h"
/* Text, festivals and the default tables stay in the generated CAL1. Only
 * the calculation rows can be supplied by the separate Lite NVM record. */
typedef builtin_calendar_section_t section_t;
#define m_sections builtin_calendar_sections
#define m_holiday_year BUILTIN_CALENDAR_HOLIDAY_YEAR
bool calendar_resources_init(void) { return true; }
bool calendar_resources_ready(void) { return true; }
bool calendar_resources_retry_init(void) { return true; }
static const uint8_t *calendar_override(void)
{
    uint16_t length;
    const uint8_t *data = lite_store_view(LITE_CALENDAR_TYPE, &length, NULL, NULL);
    return data && length >= 18U ? data : NULL;
}

uint16_t calendar_resources_year_min(void)
{
    const uint8_t *data = calendar_override();
    uint16_t year = data ? resource_decode_u16(data) : BUILTIN_CALENDAR_YEAR_MIN;
    return year < BUILTIN_CALENDAR_YEAR_MIN ? year : BUILTIN_CALENDAR_YEAR_MIN;
}

uint16_t calendar_resources_year_max(void)
{
    const uint8_t *data = calendar_override();
    uint16_t year = data ? resource_decode_u16(data + 2) : BUILTIN_CALENDAR_YEAR_MAX;
    return year > BUILTIN_CALENDAR_YEAR_MAX ? year : BUILTIN_CALENDAR_YEAR_MAX;
}

static const uint8_t *override_row(uint16_t year)
{
    const uint8_t *data = calendar_override();
    return data && year >= resource_decode_u16(data) && year <= resource_decode_u16(data + 2)
        ? data + 11U + 7U * (year - resource_decode_u16(data)) : NULL;
}

static bool builtin_year(uint16_t year)
{
    return year >= BUILTIN_CALENDAR_YEAR_MIN && year <= BUILTIN_CALENDAR_YEAR_MAX;
}

bool calendar_lite_supports_year(uint16_t year)
{
    return builtin_year(year) || override_row(year) != NULL;
}

bool calendar_lite_lunar_data(uint16_t year, uint32_t date, uint32_t *new_year, uint32_t *months)
{
    const uint8_t *row = override_row(year);
    if (row) {
        uint32_t packed = resource_get_u32(row);
        uint32_t spring = ((uint32_t)year << 9) | (packed >> 17);
        if (date < spring) {
            packed = resource_get_u32(row - 7U);
            spring = ((uint32_t)(year - 1U) << 9) | (packed >> 17);
        }
        *new_year = spring;
        *months = packed & 0x1FFFFU;
        return true;
    }
    if (!builtin_year(year)) return false;
    uint16_t index = year - BUILTIN_CALENDAR_YEAR_MIN + 2U;
    if (!calendar_resource_u32(CAL_RES_SOLAR_NEW_YEAR, index, new_year)) return false;
    if (date < *new_year && !calendar_resource_u32(CAL_RES_SOLAR_NEW_YEAR, --index, new_year)) return false;
    return calendar_resource_u32(CAL_RES_LUNAR_MONTH_DAYS, index, months);
}

bool calendar_lite_jieqi_bits(uint16_t year, uint8_t byte, uint8_t *bits)
{
    const uint8_t *row = override_row(year);
    if (row) {
        *bits = row[4U + byte];
        return true;
    }
    return builtin_year(year) && calendar_resource_u8(CAL_RES_JIEQI_YEAR_BITS,
        (year - BUILTIN_CALENDAR_YEAR_MIN + 1U) * 3U + byte, bits);
}

bool calendar_lite_validate(const uint8_t *data, uint16_t length)
{
    if (length < 18U || length > LITE_CALENDAR_MAX) return false;
    uint16_t min = resource_decode_u16(data), max = resource_decode_u16(data + 2);
    if (min < 1584U || max < min || max > 4095U || length != 4U + 7U * (max - min + 2U))
        return false;
    unsigned previous_spring = 0, previous_days = 0;
    for (uint16_t year = min - 1U; year <= max; ++year) {
        uint32_t packed = resource_get_u32(data + 4U + 7U * (year - min + 1U));
        unsigned spring = packed >> 17, leap_month = (packed >> 13) & 15U;
        unsigned day = spring & 31U, month = spring >> 5;
        if (leap_month > 12U || !((month == 1U && day >= 21U) || (month == 2U && day && day <= 20U)))
            return false;
        spring = day + (month == 2U ? 31U : 0U);
        unsigned lengths = packed & 0x1FFFU, days = leap_month ? 377U : 348U;
        if (!leap_month) lengths >>= 1;
        for (; lengths; lengths &= lengths - 1U) ++days;
        if (days - (leap_month ? 383U : 353U) > 2U) return false;
        if (previous_spring && previous_days + previous_spring != 365U + is_leap(year - 1U) + spring)
            return false;
        previous_spring = spring;
        previous_days = days;
    }
    return true;
}
uint16_t calendar_resources_holiday_year(void) { return BUILTIN_CALENDAR_HOLIDAY_YEAR; }
#else
typedef struct { uint32_t offset; uint16_t item_size, count; } section_t;
static section_t m_sections[CAL_SECTIONS];
static uint16_t m_year_min, m_year_max, m_holiday_year;
static bool m_attempted, m_ready;

bool calendar_resources_init(void)
{
    static const uint8_t sizes[CAL_SECTIONS] = {7,4,7,4,4,4,4,7,4,4,1,1,12,12,2,10};
    /* Zero denotes a variable-length section, validated against its metadata. */
    static const uint8_t counts[CAL_SECTIONS] = {13,2,31,7,12,10,12,24,0,0,0,24,0,0,0,5};
    uint8_t header[CAL_HEADER_SIZE];
    uint32_t length;
    if (m_attempted) return m_ready;
    m_attempted = true;
    if (resource_store_mount() != RS_OK ||
        resource_store_open(RS_PART_CALENDAR_RESOURCES, &length) != RS_OK ||
        length < CAL_HEADER_SIZE + CAL_SECTIONS * CAL_ENTRY_SIZE ||
        resource_store_read(RS_PART_CALENDAR_RESOURCES, 0, header, sizeof(header)) != RS_OK ||
        resource_get_u32(header) != CAL_MAGIC || resource_decode_u16(header + 4) != CAL_VERSION ||
        resource_decode_u16(header + 6) != CAL_SECTIONS) return false;
    m_year_min = resource_decode_u16(header + 8);
    m_year_max = resource_decode_u16(header + 10);
    m_holiday_year = resource_decode_u16(header + 12);
    /* CAL1 encodes solar years in 12 bits and includes the preceding lunar year. */
    if (m_year_min < 1584U || m_year_max < m_year_min || m_year_max > 4095U ||
        m_holiday_year < 1583U || m_holiday_year > 4095U ||
        header[14] || header[15]) return false;
    uint32_t end = CAL_HEADER_SIZE + CAL_SECTIONS * CAL_ENTRY_SIZE;
    for (unsigned i = 0; i < CAL_SECTIONS; ++i) {
        uint8_t raw[CAL_ENTRY_SIZE];
        if (resource_store_read(RS_PART_CALENDAR_RESOURCES,
                                CAL_HEADER_SIZE + i * CAL_ENTRY_SIZE,
                                raw, sizeof(raw)) != RS_OK ||
            resource_decode_u16(raw) != i + 1U || resource_decode_u16(raw + 6) != 0U) return false;
        section_t *s = &m_sections[i];
        s->item_size = resource_decode_u16(raw + 2);
        s->count = resource_decode_u16(raw + 4);
        s->offset = resource_get_u32(raw + 8);
        uint32_t bytes = resource_get_u32(raw + 12);
        if (s->item_size != sizes[i] || (counts[i] && s->count != counts[i]) ||
            bytes != (uint32_t)s->item_size * s->count ||
            s->offset < end || s->offset > length || bytes > length - s->offset) return false;
        end = s->offset + bytes;
    }
    uint32_t years = (uint32_t)m_year_max - m_year_min + 1U;
    if (m_sections[CAL_RES_LUNAR_MONTH_DAYS - 1U].count != years + 2U ||
        m_sections[CAL_RES_SOLAR_NEW_YEAR - 1U].count != years + 2U ||
        m_sections[CAL_RES_JIEQI_YEAR_BITS - 1U].count != (years + 1U) * 3U) return false;
    /* Both lunar tables start with the same base year, followed by its data. */
    for (unsigned i = CAL_RES_LUNAR_MONTH_DAYS; i <= CAL_RES_SOLAR_NEW_YEAR; ++i) {
        uint8_t raw[4];
        if (resource_store_read(RS_PART_CALENDAR_RESOURCES, m_sections[i - 1U].offset,
                                raw, sizeof(raw)) != RS_OK ||
            resource_get_u32(raw) != (uint32_t)m_year_min - 1U) return false;
    }
    m_ready = true;
    return true;
}

bool calendar_resources_ready(void) { return calendar_resources_init(); }
bool calendar_resources_retry_init(void)
{
    m_attempted = m_ready;
    return calendar_resources_init();
}
uint16_t calendar_resources_year_min(void) { return calendar_resources_init() ? m_year_min : 0U; }
uint16_t calendar_resources_year_max(void) { return calendar_resources_init() ? m_year_max : 0U; }
uint16_t calendar_resources_holiday_year(void) { return calendar_resources_init() ? m_holiday_year : 0U; }
#endif

bool calendar_resource_read(calendar_resource_section_t section, uint16_t index,
                            void *data, size_t length)
{
    if (!calendar_resources_init() || section < 1 || section >= CAL_RES_SECTION_COUNT || !data)
        return false;
    const section_t *s = &m_sections[section - 1U];
    if (index >= s->count || length != s->item_size) return false;
#if EPD_IS_LITE
    memcpy(data,builtin_calendar_data+s->offset+(uint32_t)index*s->item_size,length);
    return true;
#else
    return resource_store_read(RS_PART_CALENDAR_RESOURCES,
                               s->offset + (uint32_t)index * s->item_size,
                               data, length) == RS_OK;
#endif
}

bool calendar_resource_text(calendar_resource_section_t section, uint16_t index,
                            char *text, size_t capacity)
{
    if (!calendar_resources_init() || section < 1 || section >= CAL_RES_SECTION_COUNT ||
        !text || !capacity) return false;
    const section_t *s = &m_sections[section - 1U];
    if (index >= s->count || s->item_size > capacity ||
#if EPD_IS_LITE
        !calendar_resource_read(section,index,text,s->item_size)) return false;
#else
        resource_store_read(RS_PART_CALENDAR_RESOURCES,
                            s->offset + (uint32_t)index * s->item_size,
                            text, s->item_size) != RS_OK) return false;
#endif
    text[capacity - 1U] = '\0';
    return resource_text_terminated(text, s->item_size);
}

bool calendar_resource_u32(calendar_resource_section_t section, uint16_t index,
                           uint32_t *value)
{
    uint8_t raw[4];
    if (!value || !calendar_resource_read(section, index, raw, sizeof(raw))) return false;
    *value = resource_get_u32(raw);
    return true;
}

bool calendar_resource_u8(calendar_resource_section_t section, uint16_t index,
                          uint8_t *value)
{
    return value && calendar_resource_read(section, index, value, 1U);
}

bool calendar_resource_festival(calendar_resource_section_t section,
                                uint8_t month, uint8_t day,
                                char *name, size_t capacity)
{
    uint8_t raw[12];
    if (!calendar_resources_init() || !name || capacity < 10U ||
        (section != CAL_RES_SOLAR_FESTIVALS && section != CAL_RES_LUNAR_FESTIVALS))
        return false;
    const section_t *s = &m_sections[section - 1U];
    if (s->item_size != sizeof(raw)) return false;
    for (uint16_t i = 0; i < s->count; ++i) {
        if (!calendar_resource_read(section, i, raw, sizeof(raw))) return false;
        if (raw[0] == month && raw[1] == day && resource_text_terminated((const char *)raw + 2, 10U)) {
            memcpy(name, raw + 2, 10U);
            name[capacity - 1U] = '\0';
            return true;
        }
    }
    return false;
}

bool calendar_resource_holiday(uint16_t year, uint8_t month, uint8_t day, bool *work)
{
#if EPD_IS_LITE
    int overridden = lite_holiday_lookup(year, month, day, work);
    if (overridden >= 0) return overridden != 0;
#endif
    uint8_t raw[2];
    if (!calendar_resources_init() || !work || year != m_holiday_year) return false;
    const section_t *s = &m_sections[CAL_RES_HOLIDAYS - 1U];
    if (s->item_size != sizeof(raw)) return false;
    for (uint16_t i = 0; i < s->count; ++i) {
        if (!calendar_resource_read(CAL_RES_HOLIDAYS, i, raw, sizeof(raw))) return false;
        uint16_t value = resource_decode_u16(raw);
        if (((value >> 8) & 0xFU) == month && (value & 0xFFU) == day) {
            *work = (value >> 12) != 0U;
            return true;
        }
    }
    return false;
}

void calendar_resources_invalidate(void)
{
#if !EPD_IS_LITE
    memset(m_sections, 0, sizeof(m_sections));
    m_year_min = m_year_max = m_holiday_year = 0U;
    m_attempted = m_ready = false;
#endif
}

#if defined(CALENDAR_RESOURCES_HOST_TEST)
void calendar_resources_host_reset(void) { calendar_resources_invalidate(); }
#endif
