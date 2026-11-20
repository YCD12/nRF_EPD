/* Legacy read compatibility only. Lite never loads or persists annotations. */
#include "calendar_annotations.h"
#include "calendar_annotations_store.h"
#include <string.h>

static const uint8_t empty[16] = {'A','N','N','O',1,16,0,0};

uint16_t calendar_annotations_blob(const uint8_t **data)
{
    if (data) *data = empty;
    return sizeof(empty);
}
uint16_t calendar_annotations_notify_chunk(uint16_t offset, uint8_t *out, uint16_t size)
{
    if (!out || size <= CALENDAR_ANNO_NOTIFY_HDR || offset >= sizeof(empty)) return 0;
    uint16_t length = sizeof(empty) - offset;
    if (length > size - CALENDAR_ANNO_NOTIFY_HDR) length = size - CALENDAR_ANNO_NOTIFY_HDR;
    out[0] = CALENDAR_ANNO_NOTIFY;
    out[1] = (uint8_t)offset; out[2] = 0;
    out[3] = sizeof(empty); out[4] = 0;
    memcpy(out + CALENDAR_ANNO_NOTIFY_HDR, empty + offset, length);
    return length + CALENDAR_ANNO_NOTIFY_HDR;
}
bool calendar_annotations_get(uint16_t y, uint8_t m, uint8_t d, calendar_annotation_t *a)
{
    (void)y; (void)m; (void)d;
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
