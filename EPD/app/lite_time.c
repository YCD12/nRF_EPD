#include "lite_time.h"
#include "lite_nvm.h"
#include "epd_ext_protocol.h"
#include "resource_store.h"
#include <string.h>
static uint8_t state,source;
static uint16_t generation;
static uint32_t last_date,saved_date,last_write,due,first_sync,writing_date;
static bool has_date,pending,writing,initial;
static bool shutting_down;
static uint32_t shutdown_deadline;
uint32_t lite_time_boot(bool power_on) {
    uint8_t a[9];uint16_t len=0;
    state=EPD_TIME_STATE_INVALID;has_date=false;pending=writing=shutting_down=false;
    last_date=saved_date=last_write=due=first_sync=0;generation=1;initial=true;source=0;
    if(!power_on && lite_store_read(3,a,sizeof(a),&len,NULL,NULL) && len==9 &&
       a[4]==EPD_TIME_BASIS_DEVICE_LOCAL_EPOCH && a[6]==1) {
        last_date=resource_get_u32(a);
        if(last_date && last_date%86400U==0) {
            saved_date=last_date;has_date=true;state=EPD_TIME_STATE_LAST_KNOWN;
            source=EPD_TIME_SOURCE_RESTORED_ANCHOR;
        }
    }
    return last_date;
}
bool lite_time_valid(void) { return state==EPD_TIME_STATE_VALID; }
bool lite_time_has_date(void) { return has_date; }
uint16_t lite_time_generation(void) { return generation; }
void lite_time_sync(uint32_t epoch,uint8_t src,uint32_t now) {
    state=EPD_TIME_STATE_VALID;has_date=true;source=src;++generation;
    last_date=epoch/86400U*86400U;
    if(!pending) first_sync=now;
    pending=true;due=now+5;
    if((uint32_t)(due-first_sync)>30) due=first_sync+30;
}
void lite_time_refreshed(uint32_t epoch) {
    if(lite_time_valid() && epoch/86400U*86400U!=saved_date) pending=true;
}
bool lite_time_shutdown_ready(uint32_t epoch,uint32_t now) {
    return !writing && (!lite_time_valid() || !pending ||
        (!initial && epoch/86400U*86400U==saved_date && (uint32_t)(now-last_write)<3600));
}
void lite_time_prepare_shutdown(uint32_t epoch,uint32_t now) {
    shutting_down=true;
    shutdown_deadline=now+10U;
    if(lite_time_valid()) {
        if(epoch/86400U*86400U!=saved_date || initial) pending=true;
        due=now;
    }
}
void lite_time_process(uint32_t epoch,uint32_t now) {
    if(writing) {
        bool ok;
        if(!lite_nvm_take(3,&ok,NULL,NULL)) return;
        writing=false;
        if(ok) { saved_date=writing_date; last_write=now;initial=false; }
        else {
            /* The previous committed date remains the reset recovery anchor.
             * A failed best-effort shutdown save must not hold System ON. */
            pending=!shutting_down;due=now+30;
            if(shutting_down) shutdown_deadline=now;
        }
    }
    if(!lite_time_valid()) return;
    /* Never abandon accepted I/O above; only stop admitting a new anchor. */
    if(shutting_down && (int32_t)(now-shutdown_deadline)>=0) { pending=false;return; }
    uint32_t day=epoch/86400U*86400U;
    if(day!=last_date) { last_date=day;++generation;pending=true; }
    if(!pending || (int32_t)(now-due)<0 ||
       (!initial && day==saved_date && (uint32_t)(now-last_write)<3600)) return;
    uint8_t a[9]={0};resource_put_u32(a,day);a[4]=1;a[5]=source;a[6]=1;
    a[7]=(uint8_t)generation;a[8]=(uint8_t)(generation>>8);
    if(lite_nvm_submit(3,a,sizeof(a))) { writing_date=day;pending=false;writing=true; }
}
void lite_time_status(uint8_t *p,uint8_t token) {
    memset(p,0,EPD_TIME_STATUS_LEN);p[0]=EPD_RSP_TIME_STATUS;p[1]=state;
    p[2]=!lite_time_valid();p[3]=has_date;resource_put_u32(p+4,last_date);
    p[8]=1;p[9]=source;p[10]=(uint8_t)generation;p[11]=(uint8_t)(generation>>8);p[12]=token;
}
