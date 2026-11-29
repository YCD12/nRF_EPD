#include "EPD_config.h"
#include "lite_nvm.h"
#include "resource_store.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
static uint8_t owner;
static bool done, success;
static uint16_t length;
static epd_config_t payload;
static unsigned submissions;
static uint32_t completed_revision=17, completed_crc=123;
void lite_broadcast_init(void) {}
void lite_nvm_init(void) { owner=0;done=false;submissions=0; }
void lite_nvm_process(void) {}
bool lite_store_read(uint8_t t,void *p,uint16_t c,uint16_t *l,uint32_t *r,uint32_t *crc) {
    (void)t;(void)p;(void)c;(void)l;(void)r;(void)crc;return false;
}
bool lite_nvm_submit(uint8_t t,const void *p,uint16_t n) {
    if(owner) return false;
    owner=t;length=n;done=false;++submissions;
    if(n) memcpy(&payload,p,n);
    return true;
}
bool lite_nvm_take(uint8_t t,bool *ok,uint32_t *r,uint32_t *crc) {
    if(!done || t!=owner) return false;
    *ok=success;if(r)*r=completed_revision;if(crc)*crc=completed_crc;
    owner=0;done=false;return true;
}
static void complete(bool ok) { assert(owner);success=ok;done=true;epd_config_process(); }
static uint8_t take(void) {
    uint8_t r;uint32_t rev,crc;
    assert(epd_config_take_save_result(&r,&rev,&crc));
    assert(rev==17 && crc==123);return r;
}
int main(void) {
    epd_config_t cfg={0}, initial;
    epd_config_init(&cfg);epd_config_read(&initial);
    assert(epd_config_empty(&initial));
    cfg.display_mode=1;epd_config_write(&cfg);epd_config_process();
    assert(owner==1 && length==14 && payload.display_mode==1);
    uint8_t r;uint32_t rev,crc;
    assert(!epd_config_take_save_result(&r,&rev,&crc));
    assert(!epd_config_is_saved(&cfg));
    complete(true);assert(take()==RS_OK && epd_config_is_saved(&cfg));
    epd_config_write(&cfg);epd_config_process();
    assert(take()==RS_OK && submissions==1); /* same CRC/revision, no wear */
    cfg.week_start=1;epd_config_write(&cfg);epd_config_process();
    completed_revision=18;completed_crc=456;complete(false);
    assert(epd_config_take_save_result(&r,&rev,&crc) && r==RS_IO && rev==18 && crc==456);
    cfg.week_start=0;epd_config_write(&cfg);epd_config_process();
    assert(take()==RS_OK && submissions==2); /* failed attempt cannot poison dedup metadata */
    completed_revision=17;completed_crc=123;
    cfg.week_start=1;epd_config_write(&cfg);epd_config_process();
    epd_config_clear(&cfg);complete(true);assert(take()==RS_OK);
    epd_config_process();assert(owner==1 && length==0);
    complete(true);assert(owner==2 && length==0 && !epd_config_clear_complete());
    complete(false);assert(take()==RS_IO && !epd_config_clear_complete());
    assert(!epd_config_is_saved(&cfg));
    epd_config_clear(&cfg);epd_config_process();complete(true);complete(true);
    assert(owner==LITE_IDLE_CONFIG_TYPE && length==0 && !epd_config_clear_complete());
    complete(false);assert(take()==RS_IO && !epd_config_clear_complete());
    epd_config_clear(&cfg);epd_config_process();complete(true);complete(true);
    assert(owner==LITE_IDLE_CONFIG_TYPE && length==0 && !epd_config_clear_complete());
    complete(true);
    assert(epd_config_clear_complete());
    puts("PASS: config 14B, deferred ACK, dedup, save/clear ordering, clear failure");
}
