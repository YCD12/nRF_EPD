#include "lite_broadcast.h"
#include "adv_schedule.h"
#include "lite_nvm.h"
#include "resource_store.h"
#include "epd_ext_protocol.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
static bool exists, idle_exists, active, complete, success, saved_config=true;
static uint8_t stored[5], staging[6];
static uint8_t stored_idle[6], writing_type, idle_length;
static int16_t applied_ppm;
void app_clock_apply_ppm(int16_t ppm) { applied_ppm = ppm; }
static uint16_t writing_length;
static const uint8_t *write_source;
static unsigned submissions;
static uint32_t rev;
bool epd_config_is_saved(const epd_config_t *p) { (void)p;return saved_config; }
bool lite_store_read(uint8_t type,void *p,uint16_t capacity,uint16_t *length,uint32_t *r,uint32_t *crc) {
    if(type==LITE_IDLE_CONFIG_TYPE) {
        assert(capacity==sizeof(stored_idle));
        if(!idle_exists)return false;
        memcpy(p,stored_idle,sizeof(stored_idle));*length=idle_length;return true;
    }
    assert(type==2 && capacity==5);
    if(!exists)return false;
    memcpy(p,stored,5);*length=5;*r=rev;*crc=42;return true;
}
bool lite_nvm_submit(uint8_t type,const void *p,uint16_t length) {
    assert((type==2 && length==5) || (type==LITE_IDLE_CONFIG_TYPE && (length==4 || length==6)));
    if(active)return false;
    write_source=p;memcpy(staging,p,length);writing_type=type;writing_length=length;
    active=true;complete=false;++submissions;return true;
}
bool lite_nvm_take(uint8_t type,bool *ok,uint32_t *r,uint32_t *crc) {
    assert(type==writing_type);
    if(active)assert(!memcmp(write_source,staging,writing_length));
    if(!complete)return false;
    complete=active=false;*ok=success;
    if(success && type==2) {memcpy(stored,staging,5);exists=true;++rev;}
    if(success && type==LITE_IDLE_CONFIG_TYPE) {memcpy(stored_idle,staging,writing_length);idle_exists=true;idle_length=writing_length;}
    *r=success?rev:99;*crc=success?42:456;return true;
}
void resource_put_u32(uint8_t *p,uint32_t n) { for(unsigned i=0;i<4;i++)p[i]=(uint8_t)(n>>(i*8)); }
static const uint8_t *response(unsigned size,unsigned result) {
    uint16_t length;uint32_t generation;
    const uint8_t *p=lite_broadcast_response(&length,&generation);
    assert(length==size);if(size)assert(p[4]==result && generation==7);
    return p;
}
int main(void) {
    epd_config_t config;memset(&config,0xff,sizeof(config));config.wakeup_pin=16;
    uint8_t set[]={0x27,1,2,1,9,0,0x41,6,1,0};
    uint8_t get[]={0x27,0,2,1,10};
    lite_broadcast_init();assert(!lite_broadcast_on_demand() && lite_broadcast_interval()==1600);
    assert(!lite_broadcast_busy());
    lite_broadcast_request(get,5,7);lite_broadcast_disconnect();
    lite_broadcast_process(&config);response(0,0);assert(!submissions);
    assert(lite_broadcast_wakeup_valid(&config));config.cs_pin=16;
    assert(!lite_broadcast_wakeup_valid(&config));config.cs_pin=5;
    /* Full/Lite may never persist mode=1, even with a valid recovery pin. */
    set[5]=1;lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    response(5,RS_INCOMPATIBLE);lite_broadcast_response_sent();assert(!submissions);
    set[5]=0;saved_config=false; /* Interval edits do not need a wakeup pin. */
    lite_broadcast_request(set,10,7);assert(lite_broadcast_busy());
    lite_broadcast_process(&config);response(0,0);assert(active && lite_broadcast_busy());
    complete=success=true;lite_broadcast_process(&config);
    assert(response(14,RS_OK)[13]==1 && !lite_broadcast_on_demand() && lite_broadcast_interval()==1601);lite_broadcast_response_sent();
    assert(!lite_broadcast_busy());
    lite_broadcast_request(get,5,7);lite_broadcast_process(&config);
    assert(response(16,RS_OK)[15]==1);lite_broadcast_response_sent();
    lite_broadcast_applied(false);lite_broadcast_request(get,5,7);lite_broadcast_process(&config);
    assert(response(16,RS_OK)[15]==0);lite_broadcast_response_sent();
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);response(14,RS_OK);
    assert(submissions==1);lite_broadcast_response_sent();
    set[6]=0x42;lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    complete=true;success=false;lite_broadcast_process(&config);response(5,RS_IO);
    assert(!lite_broadcast_on_demand() && lite_broadcast_interval()==1601);lite_broadcast_response_sent();
    set[6]=0x41;unsigned before=submissions;
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    const uint8_t *ack=response(14,RS_OK);
    assert(ack[5]==1 && ack[9]==42 && submissions==before);
    lite_broadcast_response_sent();set[6]=0x42;
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);lite_broadcast_disconnect();
    complete=success=true;lite_broadcast_process(&config);response(0,0);assert(!lite_broadcast_on_demand());
    lite_broadcast_init();assert(!lite_broadcast_on_demand() && lite_broadcast_interval()==1602);
    lite_broadcast_request(get,5,7);lite_broadcast_process(&config);
    response(16,RS_OK);lite_broadcast_disconnect();response(0,0);
    /* A new connection queues GET while an older accepted write drains.
     * Test both outcomes; neither an old ACK nor a candidate overwrite is legal. */
    for(unsigned ok=0;ok<2;ok++) {
        set[5]=0;set[6]=(uint8_t)(0x43U+ok);
        lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
        assert(active);response(0,0);
        lite_broadcast_disconnect();lite_broadcast_request(get,5,8);
        assert(!memcmp(staging,set+5,5));
        complete=true;success=ok!=0;lite_broadcast_process(&config);
        uint16_t n;uint32_t generation;
        const uint8_t *p=lite_broadcast_response(&n,&generation);
        assert(n==16 && generation==8 && p[1]==0 && p[3]==get[4]);
        assert(!memcmp(p+5,stored,5) && !active);
        lite_broadcast_response_sent();assert(!lite_broadcast_busy());
    }
    /* A queued SET cannot reuse the first write's buffer before completion. */
    set[6]=0x45;
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);assert(active);
    lite_broadcast_disconnect();
    uint8_t next[10];memcpy(next,set,10);next[4]=11;next[6]=0x46;
    lite_broadcast_request(next,10,8);assert(!memcmp(staging,set+5,5));
    complete=success=true;lite_broadcast_process(&config);
    assert(active && !memcmp(staging,next+5,5) && !memcmp(stored,set+5,5));response(0,0);
    complete=success=true;lite_broadcast_process(&config);
    uint16_t n;uint32_t generation;
    const uint8_t *p=lite_broadcast_response(&n,&generation);
    assert(n==14 && generation==8 && p[3]==11 && !memcmp(stored,next+5,5));
    lite_broadcast_response_sent();
    /* CCCD cancellation uses the same transport reset: accepted I/O survives,
     * but no undeliverable reply remains to hold the connection busy. */
    set[6]=0x47;lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    assert(active);lite_broadcast_disconnect();assert(active && lite_broadcast_busy());
    complete=success=true;lite_broadcast_process(&config);
    response(0,0);assert(!active && !lite_broadcast_busy());
    /* A stored legacy demand setting recovers without boot-time Flash writes.
     * The first explicit save persists mode=0 instead of deduping old CRC. */
    before=submissions;stored[0]=1;stored[1]=0x49;
    lite_broadcast_init();assert(!lite_broadcast_on_demand() && lite_broadcast_interval()==1609);
    assert(submissions==before && stored[0]==1);
    lite_broadcast_applied(true); /* Unsupported mode is never reported active. */
    lite_broadcast_request(get,5,7);lite_broadcast_process(&config);
    const uint8_t *legacy=response(16,RS_OK);assert(!legacy[5] && !legacy[10] && !legacy[15]);
    lite_broadcast_response_sent();set[6]=0x49;
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    assert(active && submissions==before+1);
    complete=success=true;lite_broadcast_process(&config);response(14,RS_OK);
    assert(stored[0]==0);lite_broadcast_response_sent();
    lite_broadcast_init();assert(!lite_broadcast_on_demand() && lite_broadcast_interval()==1609);

    uint8_t idle_get[]={EPD_CMD_EXT,EPD_EXT_OP_GET,EPD_EXT_RECORD_IDLE_TIMEOUT,1,13};
    uint8_t idle_set[]={EPD_CMD_EXT,EPD_EXT_OP_SET,EPD_EXT_RECORD_IDLE_TIMEOUT,1,14,44,1};
    assert(lite_idle_timeout_seconds()==EPD_IDLE_TIMEOUT_DEFAULT_S);
    lite_broadcast_request(idle_get,sizeof(idle_get),7);lite_broadcast_process(&config);
    assert(resource_decode_u16(response(7,RS_OK)+5)==EPD_IDLE_TIMEOUT_DEFAULT_S);
    lite_broadcast_response_sent();
    before=submissions;
    lite_broadcast_request(idle_set,sizeof(idle_set)-1,7);lite_broadcast_process(&config);
    response(5,RS_INVALID);lite_broadcast_response_sent();assert(submissions==before);
    lite_broadcast_request(idle_set,sizeof(idle_set),7);lite_broadcast_process(&config);
    assert(active && writing_type==LITE_IDLE_CONFIG_TYPE);
    assert(lite_idle_timeout_seconds()==EPD_IDLE_TIMEOUT_DEFAULT_S);response(0,0);
    complete=success=true;lite_broadcast_process(&config);
    assert(resource_decode_u16(response(7,RS_OK)+5)==300 && lite_idle_timeout_seconds()==300);
    lite_broadcast_response_sent();
    lite_broadcast_request(idle_set,sizeof(idle_set),7);lite_broadcast_process(&config);
    response(7,RS_OK);lite_broadcast_response_sent();assert(submissions==before+1);

    idle_set[5]=idle_set[6]=0;
    lite_broadcast_request(idle_set,sizeof(idle_set),7);lite_broadcast_process(&config);
    complete=true;success=false;lite_broadcast_process(&config);
    response(5,RS_IO);lite_broadcast_response_sent();assert(lite_idle_timeout_seconds()==300);
    lite_broadcast_request(idle_set,sizeof(idle_set),7);lite_broadcast_process(&config);
    lite_broadcast_disconnect();lite_broadcast_request(idle_get,sizeof(idle_get),8);
    complete=success=true;lite_broadcast_process(&config);
    p=lite_broadcast_response(&n,&generation);
    assert(n==7 && generation==8 && p[2]==EPD_EXT_RECORD_IDLE_TIMEOUT && p[3]==idle_get[4]);
    assert(resource_decode_u16(p+5)==0);lite_broadcast_response_sent();
    lite_broadcast_init();assert(lite_idle_timeout_seconds()==0 && lite_broadcast_interval()==1609);
    assert(applied_ppm==-298 && idle_length==4);
    uint8_t trim[]={EPD_CMD_EXT,EPD_EXT_OP_SET,EPD_EXT_RECORD_CLOCK_TRIM,1,17,0xd1,7};
    lite_broadcast_request(trim,7,7);lite_broadcast_process(&config);
    response(5,RS_INVALID);lite_broadcast_response_sent();assert(!active);
    trim[5]=0xa2; trim[6]=0xfe; /* -350 */
    lite_broadcast_request(trim,7,7);lite_broadcast_process(&config);
    assert(active && applied_ppm==-298);
    complete=true;success=false;lite_broadcast_process(&config);
    response(5,RS_IO);lite_broadcast_response_sent();assert(applied_ppm==-298);
    lite_broadcast_request(trim,7,7);lite_broadcast_process(&config);
    complete=success=true;lite_broadcast_process(&config);
    assert((int16_t)resource_decode_u16(response(9,RS_OK)+5)==-350 && applied_ppm==-350);
    lite_broadcast_response_sent();
    idle_set[5]=90;
    lite_broadcast_request(idle_set,7,7);lite_broadcast_process(&config);
    complete=success=true;lite_broadcast_process(&config);
    response(7,RS_OK);lite_broadcast_response_sent();
    lite_broadcast_init();assert(lite_idle_timeout_seconds()==90 && applied_ppm==-350);
    trim[1]=0;
    lite_broadcast_request(trim,5,7);lite_broadcast_process(&config);
    assert((int16_t)resource_decode_u16(response(9,RS_OK)+5)==-350);
    lite_broadcast_response_sent();
    stored_idle[0]=0; /* Unrelated metadata cannot change the connection policy. */
    lite_broadcast_init();assert(lite_idle_timeout_seconds()==EPD_IDLE_TIMEOUT_DEFAULT_S);
    set[5]=0x80;set[8]=set[9]=0; /* equal endpoints */
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    response(5,RS_INVALID);lite_broadcast_response_sent();
    assert(!adv_policy_valid(ADV_DAILY | (1440U << 11)));
    assert(!adv_policy_valid(ADV_DAILY | 1440U));
    set[5]=0xab;set[8]=60;set[9]=0x20; /* 23:00 to 01:00 */
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    complete=success=true;lite_broadcast_process(&config);
    response(14,RS_OK);lite_broadcast_response_sent();
    lite_broadcast_init();
    assert(lite_broadcast_policy()==(ADV_DAILY | (1380U << 11) | 60U));
    set[5]=2;set[8]=1;set[9]=0;
    lite_broadcast_request(set,10,7);lite_broadcast_process(&config);
    complete=success=true;lite_broadcast_process(&config);
    response(14,RS_OK);lite_broadcast_response_sent();
    lite_broadcast_init();assert(lite_broadcast_policy()==ADV_OFF);
    puts("PASS: broadcast and idle settings, durable ACK, dedup, failure and reconnect");
}
