#include "EPD_config.h"
#include "lite_nvm.h"
#include "lite_broadcast.h"
#include "resource_store.h"
#include "app_util_platform.h"
#include "nrf_gpio.h"
#include <string.h>
static epd_config_t requested, snapshot, saved;
static bool pending, active, clearing, clearing_broadcast, cleared, valid, result_pending, deleting;
static uint8_t result;
static uint32_t revision, crc, saved_revision, saved_crc;

uint32_t epd_config_init(epd_config_t *cfg) {
    (void)cfg; lite_nvm_init();
    lite_broadcast_init();
    /* The soldered Flash stays deselected. No SPI/JEDEC/DPD command is sent.
     * Pins 12..15 are reserved by lite config validation, never panel GPIOs. */
    nrf_gpio_pin_set(12U);
    nrf_gpio_cfg_output(12U);
    for (unsigned pin=13U; pin<=15U; ++pin) nrf_gpio_cfg_default(pin);
    pending=active=clearing=clearing_broadcast=cleared=valid=result_pending=false;
    deleting=false;
    return 0;
}
void epd_config_read(epd_config_t *cfg) {
    uint16_t len;
    valid=lite_store_read(1,cfg,sizeof(*cfg),&len,&revision,&crc) && len==sizeof(*cfg);
    if(valid) { saved=*cfg; saved_revision=revision; saved_crc=crc; }
    else { memset(cfg,0xFF,sizeof(*cfg)); revision=crc=0; }
}
bool epd_config_read_pending(void) { return false; }
bool epd_config_retry_read(epd_config_t *cfg) { (void)cfg; return false; }
void epd_config_write(epd_config_t *cfg) {
    if(!cfg) return;
    CRITICAL_REGION_ENTER();
    if(!clearing && !cleared) { requested=*cfg; pending=true; }
    CRITICAL_REGION_EXIT();
}
void epd_config_clear(epd_config_t *cfg) {
    (void)cfg;
    CRITICAL_REGION_ENTER(); clearing=true; cleared=false; pending=false; CRITICAL_REGION_EXIT();
}
bool epd_config_clear_complete(void) { return cleared; }
bool epd_config_busy(void) { return active || pending || clearing; }
bool epd_config_is_saved(const epd_config_t *cfg) {
    return cfg && valid && !epd_config_busy() && !memcmp(cfg,&saved,sizeof(saved));
}
bool epd_config_empty(epd_config_t *cfg) {
    for(unsigned i=0;i<sizeof(*cfg);i++) if(((uint8_t *)cfg)[i]!=0xFF) return false;
    return true;
}
bool epd_config_take_save_result(uint8_t *r,uint32_t *rev,uint32_t *c) {
    if(!result_pending || !r || !rev || !c) return false;
    *r=result; *rev=revision; *c=crc; result_pending=false; return true;
}
void epd_config_process(void) {
    lite_nvm_process();
    if(active) {
        bool ok;
        if(!lite_nvm_take(clearing_broadcast?2:1,&ok,&revision,&crc)) return;
        active=false; result=ok?RS_OK:RS_IO;
        if(clearing_broadcast) {
            clearing_broadcast=false;
            if(ok) { cleared=true; clearing=false; valid=false; }
            else { clearing=false; result_pending=true; }
        } else if(ok && deleting) {
            /* Clear the persisted advertising settings before acknowledging reset.
             * Annual tables and anchors retain their own records. */
            clearing_broadcast=true;
            valid=false;
        } else {
            if(ok) {
                saved=snapshot; valid=true;
                saved_revision=revision; saved_crc=crc;
            }
            result_pending=true;
            if(!ok) clearing=false;
        }
    }
    if(active || cleared || result_pending) return;
    if(clearing) {
        if(lite_nvm_submit(clearing_broadcast?2:1,NULL,0)) { active=true; deleting=true; }
    } else if(pending) {
        CRITICAL_REGION_ENTER(); snapshot=requested; pending=false; CRITICAL_REGION_EXIT();
        if(valid && !memcmp(&snapshot,&saved,sizeof(saved))) {
            /* A failed attempt reports its own CRC, but must not replace the
             * metadata of the last durable configuration used by dedup ACKs. */
            revision=saved_revision; crc=saved_crc;
            result=RS_OK; result_pending=true;
        }
        else if(lite_nvm_submit(1,&snapshot,sizeof(snapshot))) { active=true; deleting=false; }
        else pending=true;
    }
}
