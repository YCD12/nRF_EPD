#include "lite_store.h"
#include <string.h>

#define MAGIC 0x314E544CUL /* LTN1: deliberately not FDS/ERS */
#define NONE 0xFFFFFFFFUL
#define HEAD 20U
#define ALIGN4(n) (((n) + 3U) & ~3U)
enum { IDLE, ERASE, PAGE_HEADER, COPY, RECORD, RECORD_COMMIT, PAGE_COMMIT, DONE };
static lite_store_io_t hw;
static uint32_t latest[LITE_STORE_TYPES];
static uint32_t staging[(HEAD + LITE_STORE_MAX) / 4U], page_header[4];
static const uint32_t committed = 0U;
static uint32_t active, tail, generation, dest, pos, pending_offset, seq;
static uint32_t result_crc;
static uint16_t pending_length;
static uint8_t phase, next_phase, copy_index, pending_type;
static volatile bool waiting, event_ready, event_ok;
static bool compacting, result_ready, result_ok;
static bool stage_leased;
static const uint16_t max_length[LITE_STORE_TYPES] = {14, 5, 9, 748, 8
#if defined(EPD_PROFILE_SSD1619_420)
    , LITE_ANNO_MAX, LITE_TODO_MAX
#endif
};

static uint16_t u16(const uint8_t *p) { return p[0] | ((uint16_t)p[1] << 8); }
static uint32_t u32(const uint8_t *p) {
    return p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
static uint32_t crc32(const void *data, unsigned n) {
    const uint8_t *p = data;
    uint32_t c = UINT32_MAX;
    while (n--) { c ^= *p++; for (unsigned b=0;b<8;b++) c=(c>>1)^((c&1)?0xEDB88320UL:0); }
    return ~c;
}
static bool valid_page(uint32_t p) {
    const uint8_t *h = hw.memory + p;
    return u32(h)==MAGIC && u32(h+4)==1U && u32(h+12)==0U;
}
static void scan(void) {
    memset(latest, 0xFF, sizeof(latest));
    tail = active == NONE ? 16U : active + 16U;
    if (active == NONE) return;
    uint32_t end = active + LITE_STORE_PAGE;
    while (tail + HEAD <= end) {
        const uint8_t *h = hw.memory + tail;
        if (u32(h)==NONE) {
            /* Erased first word alone does not prove a reusable tail after a
             * torn program. Any programmed byte forces safe compaction. */
            for (uint32_t i=tail; i<end; ++i)
                if (hw.memory[i]!=0xFFU) { tail=end; break; }
            break;
        }
        uint16_t len = u16(h+4);
        if (h[0]<1 || h[0]>LITE_STORE_TYPES || h[1]!=1 || len>max_length[h[0]-1] ||
            tail+ALIGN4(HEAD+len)>end || u32(h+16)!=0 ||
            u32(h+12)!=crc32(h,12) || u32(h+8)!=crc32(h+HEAD,len)) {
            tail=end; break; /* never append over a torn/unknown record */
        }
        latest[h[0]-1]=tail;
        tail += ALIGN4(HEAD+len);
    }
}
void lite_store_init(const lite_store_io_t *io) {
    hw=*io; phase=IDLE; waiting=event_ready=result_ready=stage_leased=false;
    bool a=valid_page(0), b=valid_page(LITE_STORE_PAGE);
    active = a ? 0U : (b ? LITE_STORE_PAGE : NONE);
    if (a && b && (int32_t)(u32(hw.memory+LITE_STORE_PAGE+8)-u32(hw.memory+8))>0)
        active=LITE_STORE_PAGE;
    generation=active==NONE ? 0 : u32(hw.memory+active+8);
    scan();
}
bool lite_store_read(uint8_t type, void *data, uint16_t cap,
                     uint16_t *len, uint32_t *rev, uint32_t *crc) {
    if (type<1 || type>LITE_STORE_TYPES || latest[type-1]==NONE) return false;
    const uint8_t *h=hw.memory+latest[type-1];
    uint16_t n=u16(h+4);
    if (n>cap || (n && !data)) return false;
    if(n) memcpy(data,h+HEAD,n);
    if(len) *len=n;
    if(rev) *rev=u16(h+2);
    if(crc) *crc=u32(h+8);
    return true; /* zero length is a committed tombstone */
}
const uint8_t *lite_store_view(uint8_t type, uint16_t *len, uint32_t *rev, uint32_t *crc) {
    if(type<1 || type>LITE_STORE_TYPES || latest[type-1]==NONE) return NULL;
    const uint8_t *h=hw.memory+latest[type-1];
    if(len) *len=u16(h+4);
    if(rev) *rev=u16(h+2);
    if(crc) *crc=u32(h+8);
    return h+HEAD;
}
uint8_t *lite_store_stage_acquire(void) {
    if(phase!=IDLE || stage_leased || result_ready) return NULL;
    stage_leased=true;
    return (uint8_t *)staging+HEAD;
}
void lite_store_stage_release(void) { stage_leased=false; }
bool lite_store_busy(void) { return phase!=IDLE || stage_leased; }
bool lite_store_write(uint8_t type, const void *data, uint16_t len) {
    bool leased=stage_leased && data==(uint8_t *)staging+HEAD;
    if (phase!=IDLE || (stage_leased && !leased) || result_ready || type<1 || type>LITE_STORE_TYPES ||
        len>max_length[type-1] || (len && !data)) return false;
    uint32_t previous=latest[type-1];
    seq=previous==NONE ? 1U : (uint16_t)(u16(hw.memory+previous+2)+1U);
    if(!leased) memset(staging,0xFF,sizeof(staging));
    else {
        memset(staging,0xFF,HEAD);
        memset((uint8_t *)staging+HEAD+len,0xFF,sizeof(staging)-HEAD-len);
    }
    uint8_t *h=(uint8_t *)staging;
    h[0]=type; h[1]=1; h[2]=(uint8_t)seq; h[3]=(uint8_t)(seq>>8);
    h[4]=(uint8_t)len; h[5]=(uint8_t)(len>>8); h[6]=h[7]=0;
    result_crc=crc32(data,len); staging[2]=result_crc;
    staging[3]=crc32(h,12);
    if(len && !leased) memcpy(h+HEAD,data,len);
    stage_leased=false;
    pending_type=type; pending_length=len;
    compacting=active==NONE || tail+ALIGN4(HEAD+len)>active+LITE_STORE_PAGE;
    if (compacting) {
        dest=active==0 ? LITE_STORE_PAGE : 0;
        pos=dest+16; copy_index=0;
        page_header[0]=MAGIC; page_header[1]=1; page_header[2]=generation+1; page_header[3]=NONE;
        phase=ERASE;
    } else { dest=active; pos=tail; phase=RECORD; }
    return true;
}
void lite_store_event(bool success) {
    if (waiting) { event_ok=success; event_ready=true; }
}
static void fail(void) { waiting=false; result_ok=false; result_ready=true; phase=IDLE; scan(); }
static void submit(unsigned status, uint8_t next) {
    if(status==0) { next_phase=next; }
    else { waiting=false; if(status!=1) fail(); }
}
void lite_store_process(void) {
    if (waiting) {
        if(!event_ready) return;
        waiting=false; event_ready=false;
        if(!event_ok) { fail(); return; }
        phase=next_phase;
    }
    if(phase==IDLE) return;
    if(phase==COPY) {
        while(copy_index<LITE_STORE_TYPES &&
              (copy_index+1==pending_type || latest[copy_index]==NONE)) ++copy_index;
        if(copy_index==LITE_STORE_TYPES) phase=RECORD;
    }
    if(phase==DONE) {
        if(compacting) { active=dest; ++generation; }
        scan(); phase=IDLE; result_ok=true; result_ready=true; return;
    }
    event_ready=false; waiting=true;
    switch(phase) {
    case ERASE: submit(hw.erase(dest/LITE_STORE_PAGE),PAGE_HEADER); break;
    case PAGE_HEADER: submit(hw.write(dest,page_header,4),COPY); break;
    case COPY: {
        uint32_t from=latest[copy_index], bytes=ALIGN4(HEAD+u16(hw.memory+from+4));
        if(pos+bytes+ALIGN4(HEAD+pending_length)>dest+LITE_STORE_PAGE) { fail(); break; }
        unsigned r=hw.write(pos,(const uint32_t *)(hw.memory+from),bytes/4);
        submit(r,COPY);
        if(r==0) { pos+=bytes; ++copy_index; }
        break;
    }
    case RECORD:
        pending_offset=pos;
        submit(hw.write(pos,staging,ALIGN4(HEAD+pending_length)/4),RECORD_COMMIT); break;
    case RECORD_COMMIT:
        submit(hw.write(pending_offset+16,&committed,1),compacting?PAGE_COMMIT:DONE); break;
    case PAGE_COMMIT: submit(hw.write(dest+12,&committed,1),DONE); break;
    default: fail(); break;
    }
}
bool lite_store_take_result(uint8_t *type, bool *ok, uint32_t *revision, uint32_t *crc) {
    if(!result_ready) return false;
    if(type) *type=pending_type;
    if(ok) *ok=result_ok;
    if(revision) *revision=seq;
    if(crc) *crc=result_crc;
    result_ready=false; return true;
}
