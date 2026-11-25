#include "lite_store.h"
#include "resource_store.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
static uint32_t flash_words[2048], baseline[2048];
static uint8_t *flash=(uint8_t *)flash_words;
static const uint32_t *source;
static uint32_t address, count;
static bool erase_pending, io_pending, busy_once;
static unsigned write_io(uint32_t off,const uint32_t *data,uint32_t n) {
    assert(!io_pending && off%4==0 && off+n*4<=8192);
    if(busy_once) { busy_once=false; return 1; }
    source=data; address=off; count=n; io_pending=true; erase_pending=false; return 0;
}
static unsigned erase_io(uint32_t page) {
    assert(!io_pending && page<2);
    address=page*4096; io_pending=erase_pending=true; return 0;
}
static const lite_store_io_t io={(const uint8_t *)flash_words,write_io,erase_io};
static void reboot(void) { io_pending=false; lite_store_init(&io); }
static void finish_io(void) {
    if(erase_pending) memset(flash+address,0xFF,4096);
    else for(unsigned i=0;i<count;i++) {
        assert((flash_words[address/4+i]&source[i])==source[i]);
        flash_words[address/4+i]&=source[i];
    }
    io_pending=false; lite_store_event(true);
}
static void finish(void) {
    unsigned limit=100;
    while(lite_store_busy() && limit--) { lite_store_process(); if(io_pending) finish_io(); }
    assert(limit);
    bool ok=false; assert(lite_store_take_result(NULL,&ok,NULL,NULL) && ok);
}
static unsigned read_value(unsigned type) {
    uint32_t v=0; uint16_t n=0;
    assert(lite_store_read(type,&v,4,&n,NULL,NULL) && n==4); return v;
}

static void test_legacy_rollback(void) {
    memset(flash,0xFF,8192); reboot();
    uint32_t config=11;
    uint8_t calendar[18]={1}, replacement[18]={2}, readback[18];
    assert(lite_store_write(1,&config,4)); finish();
    assert(lite_store_write(LITE_CALENDAR_TYPE,calendar,sizeof(calendar))); finish();
    config=77;
    assert(lite_store_write(1,&config,4)); finish();

    /* Emulate the old scan and its first compaction. It stops when it sees
     * the footer but must have reached the newest configuration first. */
    const uint8_t *old_latest[LITE_LEGACY_TYPES]={0};
    const uint8_t *source_page=flash+LITE_STORE_PAGE, *end=source_page+LITE_STORE_PAGE;
    for(const uint8_t *record=source_page+16; record+20<=end;) {
        uint8_t type=record[0];
        if(!type || type>LITE_LEGACY_TYPES) break;
        old_latest[type-1]=record;
        unsigned length=record[4] | ((unsigned)record[5]<<8);
        record+=(20U+length+3U)&~3U;
    }
    assert(old_latest[0] && old_latest[0][20]==77);
    memset(flash,0xFF,LITE_STORE_PAGE);
    memcpy(flash,source_page,16);
    ++flash[8]; /* the newer committed page uses the next generation */
    unsigned offset=16;
    for(unsigned i=0;i<LITE_LEGACY_TYPES;++i) {
        const uint8_t *record=old_latest[i];
        if(!record) continue;
        unsigned length=record[4] | ((unsigned)record[5]<<8);
        unsigned bytes=(20U+length+3U)&~3U;
        memcpy(flash+offset,record,bytes);
        offset+=bytes;
    }
    reboot();
    assert(read_value(1)==77);
    assert(lite_store_read(LITE_CALENDAR_TYPE,readback,sizeof(readback),NULL,NULL,NULL));
    assert(!memcmp(readback,calendar,sizeof(calendar)));

    /* Try the rollover twice. Cut power during the recovery copy first,
     * then just after the source page has been erased on retry. */
    assert(lite_store_write(LITE_CALENDAR_TYPE,replacement,sizeof(replacement)));
    lite_store_process();
    assert(io_pending && !erase_pending && address<LITE_STORE_PAGE);
    flash_words[address/4]&=source[0];
    reboot();
    assert(lite_store_read(LITE_CALENDAR_TYPE,readback,sizeof(readback),NULL,NULL,NULL));
    assert(!memcmp(readback,calendar,sizeof(calendar)));
    assert(lite_store_write(LITE_CALENDAR_TYPE,replacement,sizeof(replacement)));
    lite_store_process(); finish_io();
    lite_store_process();
    assert(io_pending && erase_pending && address==LITE_STORE_PAGE);
    finish_io();
    assert(lite_store_read(LITE_CALENDAR_TYPE,readback,sizeof(readback),NULL,NULL,NULL));
    assert(!memcmp(readback,calendar,sizeof(calendar)));
    reboot();
    assert(read_value(1)==77);
    assert(lite_store_read(LITE_CALENDAR_TYPE,readback,sizeof(readback),NULL,NULL,NULL));
    assert(!memcmp(readback,calendar,sizeof(calendar)));
    assert(lite_store_write(LITE_CALENDAR_TYPE,replacement,sizeof(replacement))); finish(); reboot();
    assert(lite_store_read(LITE_CALENDAR_TYPE,readback,sizeof(readback),NULL,NULL,NULL));
    assert(!memcmp(readback,replacement,sizeof(replacement)));
}

static void test_inline_calendar_migration(void) {
    memset(flash,0xFF,8192); reboot();
    uint32_t config=11;
    uint8_t calendar[18]={1}, readback[18];
    assert(lite_store_write(1,&config,4)); finish();
    assert(lite_store_write(LITE_CALENDAR_TYPE,calendar,sizeof(calendar))); finish();
    config=77;
    assert(lite_store_write(1,&config,4)); finish();

    /* Re-create an earlier 0x21 page with an inline type 8 followed by a
     * normal record. Keep the same payload and restore the old header CRC. */
    uint8_t *page=flash+LITE_STORE_PAGE;
    uint8_t *footer=page+LITE_STORE_PAGE-((20U+LITE_CALENDAR_MAX+3U)&~3U);
    memmove(page+16+40,page+16,48);
    memcpy(page+16,footer,40);
    page[16+6]=0;
    uint32_t header_crc=UINT32_MAX^resource_crc32(UINT32_MAX,page+16,12);
    for(unsigned i=0;i<4U;++i) page[16+12+i]=(uint8_t)(header_crc>>(8U*i));
    memset(footer,0xFF,40);
    reboot();
    assert(read_value(1)==77 && lite_store_migrate_calendar());
    finish(); reboot();
    assert(!lite_store_migrate_calendar() && read_value(1)==77);
    assert(lite_store_read(LITE_CALENDAR_TYPE,readback,sizeof(readback),NULL,NULL,NULL));
    assert(!memcmp(readback,calendar,sizeof(calendar)));
    assert(flash[16]==1U);
}

int main(void) {
    memset(flash,0xFF,8192); reboot();
    uint32_t a=11,b=22;
    assert(!lite_store_read(1,&a,4,NULL,NULL,NULL));
    uint8_t *leased=lite_store_stage_acquire();
    assert(leased && lite_store_busy() && !lite_store_stage_acquire());
    memset(leased,0x35,LITE_STORE_MAX);
    assert(!lite_store_write(1,&a,4));
    lite_store_stage_release(); assert(!lite_store_busy());
    leased=lite_store_stage_acquire(); assert(leased);
    memset(leased,0xA5,LITE_STORE_MAX);
    const uint16_t holiday_capacity=748U;
    assert(lite_store_write(4,leased,holiday_capacity));
    assert(!lite_store_stage_acquire()); finish();
    uint16_t size=0; const uint8_t *view=lite_store_view(4,&size,NULL,NULL);
    assert(view && size==holiday_capacity);
    for(unsigned i=0;i<size;i++) assert(view[i]==0xA5);
    assert(lite_store_write(1,&a,4)); a=99; /* input copied before return */
    busy_once=true; finish(); assert(read_value(1)==11);
    assert(lite_store_write(2,&b,4)); finish();
    /* Fill the active page so the next update performs compaction. */
    for(unsigned i=0;i<168;i++) { a=i; assert(lite_store_write(1,&a,4)); finish(); }
    memcpy(baseline,flash,8192);
    /* Reset before/after each physical operation, including partially written
     * words: an update is either old or complete; unrelated records survive. */
    for(unsigned cut=0;cut<25;cut++) for(unsigned torn=0;torn<8;torn++) {
        memcpy(flash,baseline,8192); reboot();
        unsigned old=read_value(1); a=999;
        assert(lite_store_write(1,&a,4));
        for(unsigned step=0;step<cut && lite_store_busy();step++) {
            lite_store_process(); if(io_pending) finish_io();
        }
        /* Start the next operation, then cut it before its completion event.
         * Cover every word of the small headers/records and partial erase. */
        lite_store_process();
        if(io_pending && erase_pending) memset(flash+address,0xFF,torn*512U);
        else if(io_pending) for(unsigned i=0;i<torn && i<count;i++)
            flash_words[address/4+i]&=source[i];
        reboot(); unsigned got=read_value(1);
        assert(got==old || got==999); assert(read_value(2)==22);
        a=1000; assert(lite_store_write(1,&a,4)); finish(); assert(read_value(1)==1000);
    }
    /* Error event must not ACK success; previous committed data remains. */
    a=2000; assert(lite_store_write(1,&a,4)); lite_store_process();
    io_pending=false; lite_store_event(false); lite_store_process();
    bool ok=true; assert(lite_store_take_result(NULL,&ok,NULL,NULL) && !ok);
    assert(read_value(1)==1000);
    assert(lite_store_write(2,NULL,0)); finish(); reboot();
    uint16_t len=99; assert(lite_store_read(2,NULL,0,&len,NULL,NULL) && len==0);
    test_legacy_rollback();
    test_inline_calendar_migration();
    puts("PASS: lite A/B store, busy/error, compaction, reset recovery, tombstones and legacy rollback");
    return 0;
}
