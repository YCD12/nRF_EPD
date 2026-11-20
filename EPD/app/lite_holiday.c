#include "lite_holiday.h"
#include "lite_nvm.h"
#include "epd_ext_protocol.h"
#include "resource_store.h"
#include "builtin_calendar_resources.h"
#include <string.h>

static uint8_t *stage;
static uint16_t total, received, session_year, session_count;
static uint32_t expected_crc, last_activity, committed_crc, committed_revision;
static uint8_t token, committed_token;
static bool writing;
/* Re-validate on content/revision changes, rather than CRC-scanning up to
 * 748 bytes for every day on every GUI page. Never cache a Flash pointer. */
static uint32_t checked_crc, checked_revision;
static uint16_t checked_length;
static bool checked, checked_valid;
static uint16_t u16(const uint8_t *p) { return p[0] | ((uint16_t)p[1]<<8); }
static void put16(uint8_t *p, uint16_t n) { p[0]=(uint8_t)n; p[1]=(uint8_t)(n>>8); }
static uint32_t crc32(const uint8_t *p, unsigned n) {
    return resource_crc32(UINT32_MAX,p,n)^UINT32_MAX;
}
static uint16_t crc16(const uint8_t *p, unsigned n) {
    uint16_t c=0xFFFF;
    while(n--) { c^=(uint16_t)*p++<<8; for(unsigned i=0;i<8;i++) c=(c&0x8000)?(uint16_t)((c<<1)^0x1021):(uint16_t)(c<<1); }
    return c;
}
static bool leap(uint16_t y) { return y%4==0 && (y%100!=0 || y%400==0); }
bool lite_holiday_validate(const uint8_t *p,uint16_t n) {
    if(!p || n<16 || n>EPD_HOLIDAY_MAX_BYTES || memcmp(p,"HOL1",4) || p[4]!=1 || p[5]) return false;
    uint16_t y=u16(p+6), count=u16(p+8), previous=0;
    if(y<BUILTIN_CALENDAR_YEAR_MIN || y>BUILTIN_CALENDAR_YEAR_MAX || count>366 ||
       n!=16+count*2 || u16(p+10)!=n || resource_get_u32(p+12)!=crc32(p+16,n-16)) return false;
    for(unsigned i=16;i<n;i+=2) {
        uint16_t v=u16(p+i), day=v&511;
        if((v&0xFC00) || day<=previous || day>365U+leap(y)) return false;
        previous=day;
    }
    return true;
}
int lite_holiday_lookup(uint16_t year,uint8_t month,uint8_t day,bool *work) {
    uint16_t n; uint32_t rev,crc;
    const uint8_t *p=lite_store_view(4,&n,&rev,&crc);
    if(!p) return -1;
    if(!checked || crc!=checked_crc || rev!=checked_revision || n!=checked_length) {
        checked_valid=lite_holiday_validate(p,n);checked=true;
        checked_crc=crc;checked_revision=rev;checked_length=n;
    }
    if(!checked_valid || u16(p+6)!=year) return -1;
    static const uint8_t days[]={31,28,31,30,31,30,31,31,30,31,30,31};
    if(!work || month<1 || month>12 || day<1 || day>days[month-1]+(month==2 && leap(year))) return 0;
    uint16_t ordinal=day;
    for(unsigned m=1;m<month;m++) ordinal+=days[m-1]+(m==2 && leap(year));
    for(unsigned i=16;i<n;i+=2) if((u16(p+i)&511)==ordinal) { *work=(u16(p+i)&512)!=0; return 1; }
    return 0;
}
void lite_holiday_cancel(void) {
    if(stage) lite_store_stage_release();
    stage=NULL; received=0; committed_token=0;
    /* An accepted Flash commit must still complete after disconnect. */
}
static uint8_t header(uint8_t *r,uint8_t op,uint8_t t,uint8_t result) {
    r[0]=EPD_RSP_EXT; r[1]=op; r[2]=3; r[3]=t; r[4]=result; return 5;
}
static uint8_t committed(uint8_t *r,uint8_t t) {
    header(r,EPD_EXT_OP_COMMIT,t,RS_OK);
    resource_put_u32(r+5,committed_revision); resource_put_u32(r+9,committed_crc); return 13;
}
uint8_t lite_holiday_process(uint32_t now,uint8_t *r,bool *changed) {
    *changed=false;
    if(stage && (uint32_t)(now-last_activity)>=30U) lite_holiday_cancel();
    if(!writing) return 0;
    bool ok;
    if(!lite_nvm_take(4,&ok,&committed_revision,&committed_crc)) return 0;
    writing=false; *changed=ok;
    if(!ok) return header(r,EPD_EXT_OP_COMMIT,token,RS_IO);
    committed_token=token;
    return committed(r,token);
}
uint8_t lite_holiday_command(const uint8_t *q,uint16_t n,uint32_t now,uint8_t *r) {
    if(n<5) return 0;
    uint8_t op=q[1], t=q[4];
    header(r,op,t,RS_INVALID);
    if(q[0]!=EPD_CMD_EXT || q[2]!=3 || q[3]!=1 || !t || n>244) return 5;
    if(writing) return header(r,op,t,RS_BUSY);
    if(stage && (uint32_t)(now-last_activity)>=30U) lite_holiday_cancel();
    if(op==EPD_EXT_OP_GET && (n==5 || n==7)) {
        uint16_t len=0; uint32_t rev=0,crc=0;
        const uint8_t *p=lite_store_view(4,&len,&rev,&crc);
        if(!p || !lite_holiday_validate(p,len)) { p=NULL; len=0; rev=crc=0; }
        header(r,op,t,RS_OK);
        if(n==5) {
            put16(r+5,BUILTIN_CALENDAR_YEAR_MIN); put16(r+7,BUILTIN_CALENDAR_YEAR_MAX);
            put16(r+9,p?u16(p+6):0); put16(r+11,len); resource_put_u32(r+13,crc);
            put16(r+17,(uint16_t)rev); r[19]=stage!=NULL; return 20;
        }
        uint16_t offset=u16(q+5);
        if(offset>len) return header(r,op,t,RS_INVALID);
        put16(r+5,offset); put16(r+7,len);
        uint16_t chunk=len-offset; if(chunk>11) chunk=11;
        if(chunk) memcpy(r+9,p+offset,chunk);
        return 9+chunk;
    }
    if(op==EPD_EXT_OP_BEGIN && n==15) {
        uint16_t y=u16(q+5), count=u16(q+7), size=u16(q+9);
        uint32_t crc=resource_get_u32(q+11);
        if(y<BUILTIN_CALENDAR_YEAR_MIN || y>BUILTIN_CALENDAR_YEAR_MAX || count>366 || size!=16+count*2) return 5;
        if(stage) {
            if(t!=token || size!=total || y!=session_year || count!=session_count || crc!=expected_crc)
                return header(r,op,t,RS_BUSY);
        } else {
            stage=lite_store_stage_acquire();
            if(!stage) return header(r,op,t,RS_BUSY);
            total=size; received=0; session_year=y; session_count=count; expected_crc=crc; token=t; committed_token=0;
        }
    } else if(op==EPD_EXT_OP_ABORT && n==5) {
        if(stage && t!=token) return header(r,op,t,RS_BUSY);
        lite_holiday_cancel(); return header(r,op,t,RS_OK);
    } else if(op==EPD_EXT_OP_COMMIT && n==5 && t==committed_token && !stage) {
        return committed(r,t);
    } else {
        if(!stage || t!=token) return 5;
        if(op==EPD_EXT_OP_DATA && n>=10) {
            uint16_t offset=u16(q+5), bytes=q[7];
            if(!bytes || n!=10+bytes || offset>received || bytes>total-offset ||
               crc16(q+10,bytes)!=u16(q+8)) return 5;
            if(offset<received) {
                if(offset+bytes>received || memcmp(stage+offset,q+10,bytes)) return 5;
            } else { memcpy(stage+offset,q+10,bytes); received+=bytes; }
        } else if(op==EPD_EXT_OP_COMMIT && n==5) {
            if(received!=total || crc32(stage,total)!=expected_crc || !lite_holiday_validate(stage,total) ||
               u16(stage+6)!=session_year || u16(stage+8)!=session_count) return 5;
            uint16_t saved_length;
            const uint8_t *saved=lite_store_view(4,&saved_length,&committed_revision,&committed_crc);
            if(saved && saved_length==total && committed_crc==expected_crc && !memcmp(saved,stage,total)) {
                /* A new upload of identical bytes is already durable. Avoid
                 * both another Flash record and an unnecessary panel refresh. */
                lite_holiday_cancel(); committed_token=t;
                return committed(r,t);
            }
            if(!lite_nvm_submit(4,stage,total)) return header(r,op,t,RS_BUSY);
            writing=true; stage=NULL; return 0;
        } else return 5;
    }
    last_activity=now;
    header(r,op,t,RS_OK); put16(r+5,received); return 7;
}
