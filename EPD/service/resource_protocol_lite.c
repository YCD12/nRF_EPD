#include "resource_protocol.h"
#include "epd_protocol.h"
void resource_protocol_set_data_limit(uint16_t n) { (void)n; }
void resource_protocol_set_handler(resource_event_handler_t h,void *c) { (void)h;(void)c; }
void resource_protocol_reset(void) {}
bool resource_protocol_entered(void) { return false; }
uint8_t resource_protocol_execute(const uint8_t *q,uint8_t n,uint8_t *a) {
    a[0]=EPD_RSP_RESOURCE;a[1]=n>1?q[1]:0;a[2]=n>2?q[2]:0;a[3]=RS_INCOMPATIBLE;return 4;
}
