/* Legacy read compatibility and the Lite internal annotation view. */
#include "calendar_annotations.h"
#include "calendar_annotations_store.h"
#include <string.h>
#include "epd_features.h"
#if EPD_FEATURE_LITE_ANNOTATIONS
#include "lite_personal.h"
#include "resource_store.h"
#endif

static const uint8_t empty[16] = {'A','N','N','O',1,16,0,0};

uint16_t calendar_annotations_blob(const uint8_t **data)
{
#if EPD_FEATURE_LITE_PERSONAL
    uint16_t length;
    const uint8_t *stored = lite_personal_data(LITE_ANNO_TYPE, &length);
    if (stored) {
        if (data) *data = stored;
        return length;
    }
#endif
    if (data) *data = empty;
    return sizeof(empty);
}
uint16_t calendar_annotations_notify_chunk(uint16_t offset, uint8_t *out, uint16_t size)
{
    const uint8_t *data;
    uint16_t total = calendar_annotations_blob(&data);
    if (!out || size <= CALENDAR_ANNO_NOTIFY_HDR || offset >= total) return 0;
    uint16_t length = total - offset;
    if (length > size - CALENDAR_ANNO_NOTIFY_HDR) length = size - CALENDAR_ANNO_NOTIFY_HDR;
    out[0] = CALENDAR_ANNO_NOTIFY;
    out[1] = (uint8_t)offset; out[2] = offset >> 8;
    out[3] = (uint8_t)total; out[4] = total >> 8;
    memcpy(out + CALENDAR_ANNO_NOTIFY_HDR, data + offset, length);
    return length + CALENDAR_ANNO_NOTIFY_HDR;
}
bool calendar_annotations_get(uint16_t y, uint8_t m, uint8_t d, calendar_annotation_t *a)
{
#if EPD_FEATURE_LITE_ANNOTATIONS
    uint16_t length = 0;
    const uint8_t *data = lite_personal_data(LITE_ANNO_TYPE, &length);
    const uint32_t date = (uint32_t)y | (uint32_t)m << 16 | (uint32_t)d << 24;
    for (uint16_t offset = 16U; offset < length; offset += 16U) {
        const uint8_t *record = data + offset;
        if (resource_get_u32(record) != date)
            continue;
        if (a) {
            a->present = true;
            a->font_size = CALENDAR_ANNOTATION_FONT_LARGE;
            a->color = (record[4] >> 3) & 3U;
            a->position = (record[4] >> 5) & 1U;
            memcpy(a->label, record + 6U, record[5]);
            a->label[record[5]] = '\0';
        }
        return true;
    }
#else
    (void)y; (void)m; (void)d;
#endif
    if (a) memset(a, 0, sizeof(*a));
    return false;
}
bool calendar_annotations_rx_active(void) { return false; }
bool calendar_annotations_rx_cancel(void) { return false; }
void calendar_annotations_store_init(void) {}
void calendar_annotations_store_process(void) {}
void calendar_annotations_store_on_applied(calendar_annotations_store_applied_fn fn) { (void)fn; }
bool calendar_annotations_store_maintenance_ready(void) { return true; }
bool calendar_annotations_store_take_save_result(uint8_t *r, uint32_t *v, uint32_t *c)
{ (void)r; (void)v; (void)c; return false; }
