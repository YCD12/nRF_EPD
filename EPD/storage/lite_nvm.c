#include "lite_nvm.h"
#include "nrf_soc.h"
#include "nrf_sdh_soc.h"
#include "sdk_errors.h"
#include "main.h"

#define BASE 0x27000UL
#define MIGRATION_OWNER UINT8_MAX
static uint8_t owner;
static bool finished, succeeded;
static uint32_t revision, data_crc;
static bool retrying;
static uint32_t retry_since;
static unsigned status(uint32_t r) {
    if(r==NRF_ERROR_BUSY) {
        uint32_t now=app_uptime_seconds();
        if(!retrying) { retrying=true;retry_since=now; }
        if((uint32_t)(now-retry_since)<10U) return 1U;
        /* BUSY never accepted this operation. Fail the transaction without
         * touching any in-flight source or fabricating a SOC completion. */
        retrying=false;return 2U;
    }
    retrying=false;
    return r==NRF_SUCCESS?0U:2U;
}
static unsigned write_io(uint32_t off,const uint32_t *data,uint32_t words) {
    if(off%4 || off>=8192 || words>(8192-off)/4) return 2;
    return status(sd_flash_write((uint32_t *)(BASE+off),data,words));
}
static unsigned erase_io(uint32_t page) {
    return page<2 ? status(sd_flash_page_erase(BASE/4096+page)) : 2U;
}
static void soc_event(uint32_t event,void *context) {
    (void)context;
    if(event==NRF_EVT_FLASH_OPERATION_SUCCESS) lite_store_event(true);
    if(event==NRF_EVT_FLASH_OPERATION_ERROR) lite_store_event(false);
}
NRF_SDH_SOC_OBSERVER(lite_flash_observer, 0, soc_event, NULL);
void lite_nvm_init(void) {
    const lite_store_io_t io={(const uint8_t *)BASE,write_io,erase_io};
    finished=retrying=false;
    lite_store_init(&io);
    owner=lite_store_migrate_calendar() ? MIGRATION_OWNER : 0U;
}
bool lite_nvm_submit(uint8_t type,const void *data,uint16_t len) {
    if(owner || !lite_store_write(type,data,len)) return false;
    owner=type; return true;
}
void lite_nvm_process(void) {
    lite_store_process();
    if(owner && !finished) {
        finished=lite_store_take_result(NULL,&succeeded,&revision,&data_crc);
        if(finished && owner==MIGRATION_OWNER) { owner=0; finished=false; }
    }
}
bool lite_nvm_take(uint8_t type,bool *ok,uint32_t *rev,uint32_t *crc) {
    if(owner!=type || !finished) return false;
    if(ok) *ok=succeeded;
    if(rev) *rev=revision;
    if(crc) *crc=data_crc;
    owner=0; finished=false; return true;
}
bool lite_nvm_busy(void) { return owner || lite_store_busy(); }
