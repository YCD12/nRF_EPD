/* Read-only adapter for shared calendar parsing; no ERS parser or SPI driver. */
#include "resource_store.h"
#include "resource_layout.h"
#include "builtin_calendar_resources.h"
#include <string.h>
rs_result_t resource_store_mount(void) { return RS_OK; }
rs_result_t resource_store_open(uint16_t id,uint32_t *n) {
    if(id!=RS_PART_CALENDAR_RESOURCES) return RS_NOT_FOUND;
    *n=BUILTIN_CALENDAR_CAL1_BYTES; return RS_OK;
}
rs_result_t resource_store_read(uint16_t id,uint32_t off,void *data,size_t n) {
    if(id!=RS_PART_CALENDAR_RESOURCES) return RS_NOT_FOUND;
    if(!data || off>BUILTIN_CALENDAR_CAL1_BYTES || n>BUILTIN_CALENDAR_CAL1_BYTES-off) return RS_INVALID;
    memcpy(data,builtin_calendar_cal1_blob+off,n);return RS_OK;
}
rs_result_t resource_store_find(uint16_t id,rs_partition_t *p) { (void)id;(void)p;return RS_NOT_FOUND; }
rs_result_t resource_store_info(uint16_t id,rs_package_info_t *p) { (void)id;(void)p;return RS_NOT_FOUND; }
rs_result_t resource_store_open_info(uint16_t id,rs_package_info_t *p) { (void)id; if(p)memset(p,0,sizeof(*p));return RS_NOT_FOUND; }
void resource_store_render_begin(void) {}
bool resource_store_render_valid(void) { return true; }
rs_result_t resource_store_begin(uint16_t id,uint32_t n,uint32_t c,uint32_t r) { (void)id;(void)n;(void)c;(void)r;return RS_INCOMPATIBLE; }
rs_result_t resource_store_erase(uint16_t id,uint32_t off) { (void)id;(void)off;return RS_INCOMPATIBLE; }
rs_result_t resource_store_write(uint32_t off,const uint8_t *data,size_t n) { (void)off;(void)data;(void)n;return RS_INCOMPATIBLE; }
rs_result_t resource_store_buffered_write(uint32_t off,const uint8_t *data,size_t n) { return resource_store_write(off,data,n); }
rs_result_t resource_store_commit(void) { return RS_INCOMPATIBLE; }
void resource_store_abort(void) {}
uint16_t resource_store_active(void) { return 0; }
uint32_t resource_store_received(void) { return 0; }
uint32_t resource_store_accepted(void) { return 0; }
uint32_t resource_get_u32(const uint8_t *p) { return p[0]|((uint32_t)p[1]<<8)|((uint32_t)p[2]<<16)|((uint32_t)p[3]<<24); }
void resource_put_u32(uint8_t *p,uint32_t n) { for(unsigned i=0;i<4;i++)p[i]=(uint8_t)(n>>(8*i)); }
