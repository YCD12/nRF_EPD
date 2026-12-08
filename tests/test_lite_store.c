#include "lite_store.h"
#include "resource_store.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#if LITE_STORE_TODO_FOOTER
#include "EPD_config.h"
#include "GUI.h"
#else
#include "todo_items.h"
#endif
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
static uint32_t payload_crc(const void *bytes, unsigned length) {
    return resource_crc32(UINT32_MAX,bytes,length)^UINT32_MAX;
}
static void store_word(uint8_t *bytes, uint32_t value) {
    for (unsigned i=0;i<4;++i) bytes[i]=(uint8_t)(value>>(8U*i));
}

static void test_idle_policy_record(void) {
    memset(flash,0xFF,8192); reboot();
    const uint8_t policy[4]={'I','D',0,0}, calendar[18]={1};
    assert(lite_store_write(LITE_IDLE_CONFIG_TYPE,policy,sizeof(policy))); finish();
    assert(lite_store_write(LITE_CALENDAR_TYPE,calendar,sizeof(calendar))); finish();
    reboot();
    uint8_t saved[4]; uint16_t length;
    assert(lite_store_read(LITE_IDLE_CONFIG_TYPE,saved,sizeof(saved),&length,NULL,NULL));
    assert(length==sizeof(policy) && !memcmp(saved,policy,length));
    assert(lite_store_write(LITE_IDLE_CONFIG_TYPE,NULL,0)); finish(); reboot();
    assert(lite_store_read(LITE_IDLE_CONFIG_TYPE,NULL,0,&length,NULL,NULL) && !length);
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
    assert(read_value(1)==77 && lite_store_migrate());
    finish(); reboot();
    assert(!lite_store_migrate() && read_value(1)==77);
    assert(lite_store_read(LITE_CALENDAR_TYPE,readback,sizeof(readback),NULL,NULL,NULL));
    assert(!memcmp(readback,calendar,sizeof(calendar)));
    assert(flash[16]==1U);
}

#if LITE_STORE_TODO_FOOTER
enum { OLD_750_TYPES = 5, RECORD_HEAD = 20, CALENDAR_FOOTER_BYTES = 144,
       TODO_FOOTER_OFFSET = LITE_STORE_PAGE - CALENDAR_FOOTER_BYTES - RECORD_HEAD - LITE_TODO_MAX };
static const epd_config_t todo_config = {20,19,6,5,4,3,2,7,16,18,255,MODE_TODO,1,30};

static unsigned record_bytes(const uint8_t *record) {
    unsigned length=record[4] | ((unsigned)record[5]<<8);
    return (RECORD_HEAD+length+3U)&~3U;
}
static uint8_t *newest_page(void) {
    uint8_t *second=flash+LITE_STORE_PAGE;
    return resource_decode_u32(second+12)==0 && (resource_decode_u32(flash+12)!=0 ||
           resource_decode_u32(second+8)>resource_decode_u32(flash+8)) ? second : flash;
}
static void legacy_scan_750(const uint8_t *page, const uint8_t **records) {
    const uint8_t *end=page+LITE_STORE_PAGE;
    for (const uint8_t *h=page+16; h+RECORD_HEAD<=end;) {
        if (!h[0] || h[0]>OLD_750_TYPES) break;
        unsigned length=h[4] | ((unsigned)h[5]<<8);
        unsigned bytes=record_bytes(h);
        assert(bytes<=(unsigned)(end-h) && h[1]==1 && resource_decode_u32(h+16)==0);
        assert(resource_decode_u32(h+8)==payload_crc(h+RECORD_HEAD,length));
        assert(resource_decode_u32(h+12)==payload_crc(h,12));
        records[h[0]-1]=h;
        h+=bytes;
    }
}
static void assert_todo_config(const epd_config_t *expected) {
    epd_config_t actual;
    uint32_t crc;
    assert(lite_store_read(1,&actual,sizeof(actual),NULL,NULL,&crc));
    assert(!memcmp(&actual,expected,sizeof(actual)) && crc==payload_crc(expected,sizeof(*expected)));
}
static void assert_payload(uint8_t type, const void *expected, uint16_t size) {
    uint16_t length=0;
    const uint8_t *actual=lite_store_view(type,&length,NULL,NULL);
    assert(actual && length==size && !memcmp(actual,expected,size));
}
static void test_todo_rollback(void) {
    memset(flash,0xFF,8192); reboot();
    uint8_t todo[LITE_TODO_MAX]={12}, calendar[18]={33};
    uint32_t holiday=2027;
    assert(lite_store_write(LITE_CALENDAR_TYPE,calendar,sizeof(calendar))); finish();
    assert(lite_store_write(LITE_TODO_TYPE,todo,sizeof(todo))); finish();
    assert(lite_store_write(1,&todo_config,sizeof(todo_config))); finish();
    assert(lite_store_write(4,&holiday,sizeof(holiday))); finish();
    assert_todo_config(&todo_config);

    uint8_t *source_page=newest_page();
    const uint8_t *records[OLD_750_TYPES]={0};
    legacy_scan_750(source_page,records);
    epd_config_t fallback=todo_config;
    fallback.display_mode=MODE_CALENDAR;
    assert(records[0] && !memcmp(records[0]+RECORD_HEAD,&fallback,sizeof(fallback)));
    assert(records[3] && resource_decode_u32(records[3]+RECORD_HEAD)==holiday);
    assert(source_page[TODO_FOOTER_OFFSET]==LITE_TODO_TYPE);

    /* An older build compacts the records it knows. Both footers can still be
     * recovered from the previous page when this firmware boots again. */
    uint8_t *dest=source_page==flash ? flash+LITE_STORE_PAGE : flash;
    memset(dest,0xFF,LITE_STORE_PAGE);
    memcpy(dest,source_page,16);
    store_word(dest+8,resource_decode_u32(source_page+8)+1U);
    unsigned offset=16;
    for (unsigned i=0;i<OLD_750_TYPES;++i) if (records[i]) {
        unsigned bytes=record_bytes(records[i]);
        memcpy(dest+offset,records[i],bytes);
        offset+=bytes;
    }
    reboot(); assert_todo_config(&todo_config); assert(read_value(4)==holiday);
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    assert_payload(LITE_CALENDAR_TYPE,calendar,sizeof(calendar));

    uint8_t replacement[23]={1};
    assert(lite_store_write(LITE_TODO_TYPE,replacement,sizeof(replacement)));
    lite_store_process(); assert(io_pending && !erase_pending); finish_io();
    lite_store_process();
    assert(io_pending && !erase_pending && flash+address==dest+TODO_FOOTER_OFFSET);
    flash_words[address/4]&=source[0]; /* power cut during TODO recovery copy */
    reboot();
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    assert(lite_store_write(LITE_TODO_TYPE,replacement,sizeof(replacement)));
    lite_store_process(); assert(io_pending && !erase_pending); finish_io();
    lite_store_process(); assert(io_pending && erase_pending && flash+address==source_page); finish_io();
    reboot(); /* Previous page is gone, but both restored footers are durable. */
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    assert_payload(LITE_CALENDAR_TYPE,calendar,sizeof(calendar));
    assert_todo_config(&todo_config); assert(read_value(4)==holiday);
    assert(lite_store_write(LITE_TODO_TYPE,replacement,sizeof(replacement))); finish(); reboot();
    assert_payload(LITE_TODO_TYPE,replacement,sizeof(replacement));
}

static uint8_t *inline_record(uint8_t *record, uint8_t type, const void *payload, uint16_t length) {
    record[0]=type; record[1]=1; record[2]=1; record[3]=0;
    record[4]=(uint8_t)length; record[5]=(uint8_t)(length>>8); record[6]=record[7]=0;
    store_word(record+8,payload_crc(payload,length));
    store_word(record+12,payload_crc(record,12));
    store_word(record+16,0);
    memcpy(record+RECORD_HEAD,payload,length);
    return record+record_bytes(record);
}
static void test_overlapping_rollback(void) {
    memset(flash,0xFF,8192); reboot();
    uint8_t todo[LITE_TODO_MAX]={13}, calendar[18]={27}, holiday[748]={0}, annotation[LITE_ANNO_MAX]={36};
    uint32_t old_broadcast=50, new_broadcast=70;
    assert(lite_store_write(LITE_CALENDAR_TYPE,calendar,sizeof(calendar))); finish();
    assert(lite_store_write(LITE_TODO_TYPE,todo,sizeof(todo))); finish();
    assert(lite_store_write(LITE_ANNO_TYPE,annotation,sizeof(annotation))); finish();
    assert(lite_store_write(1,&todo_config,sizeof(todo_config))); finish();

    uint8_t *source_page=newest_page(), *old_page=source_page==flash ? flash+LITE_STORE_PAGE : flash;
    const uint8_t *records[OLD_750_TYPES]={0};
    legacy_scan_750(source_page,records);
    memset(old_page,0xFF,LITE_STORE_PAGE);
    memcpy(old_page,source_page,16);
    store_word(old_page+8,resource_decode_u32(source_page+8)+1U);
    memcpy(old_page+16,records[0],record_bytes(records[0]));
    uint8_t *next=old_page+16+record_bytes(records[0]);
    next=inline_record(next,2,&old_broadcast,sizeof(old_broadcast));
    for (unsigned i=0;i<4U;++i) {
        holiday[0]=(uint8_t)i;
        next=inline_record(next,4,holiday,sizeof(holiday));
    }
    assert(next>old_page+TODO_FOOTER_OFFSET);
    memcpy(baseline,flash,8192);

    /* The old log runs across the TODO slot. Preserve the newest settings on
     * the page with TODO first, then erase the old log and compact normally. */
    for (unsigned cut=0;cut<14;cut++) for (unsigned torn=0;torn<9;torn++) {
        memcpy(flash,baseline,8192); reboot();
        assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast)));
        for (unsigned step=0;step<cut && lite_store_busy();step++) {
            lite_store_process(); if(io_pending) finish_io();
        }
        lite_store_process();
        if (io_pending && erase_pending) memset(flash+address,0xFF,torn*512U);
        else if (io_pending) for (unsigned i=0;i<torn*32U && i<count;i++) flash_words[address/4+i]&=source[i];
        reboot();
        assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
        assert_payload(LITE_CALENDAR_TYPE,calendar,sizeof(calendar));
        assert_payload(LITE_ANNO_TYPE,annotation,sizeof(annotation));
        assert_payload(4,holiday,sizeof(holiday));
        assert_todo_config(&todo_config);
        unsigned broadcast=read_value(2);
        assert(broadcast==old_broadcast || broadcast==new_broadcast);
        assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast))); finish(); reboot();
        assert(read_value(2)==new_broadcast);
        assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
        assert_payload(LITE_ANNO_TYPE,annotation,sizeof(annotation));
    }

    /* Power can fail after the first snapshot, before its original page is
     * erased. A legacy build can then append settings to that original log. */
    memcpy(flash,baseline,8192); reboot();
    assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast)));
    lite_store_process();
    assert(io_pending && !erase_pending);
    assert(flash+address>=source_page && flash+address<source_page+TODO_FOOTER_OFFSET);
    finish_io(); reboot();
    epd_config_t newer_config=todo_config;
    newer_config.mosi_pin=22;
    newer_config.display_mode=MODE_CALENDAR;
    uint32_t newer_broadcast=55;
    uint8_t *new_record=next;
    next=inline_record(new_record,1,&newer_config,sizeof(newer_config));
    new_record[2]=2;
    store_word(new_record+12,payload_crc(new_record,12));
    uint8_t *later_config=inline_record(next,2,&newer_broadcast,sizeof(newer_broadcast));
    next[2]=2;
    store_word(next+12,payload_crc(next,12));
    uint32_t rollback_changes[2048];
    memcpy(rollback_changes,flash,sizeof(rollback_changes));
    reboot();
    assert_todo_config(&newer_config);
    assert(read_value(2)==newer_broadcast);
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));

    /* Cut power again after one updated record is mirrored. The rest of the
     * newer old settings must still be readable and recover on retry. */
    assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast)));
    lite_store_process();
    assert(io_pending && !erase_pending && count>10U);
    for (unsigned i=0;i<10U;++i) flash_words[address/4+i]&=source[i];
    reboot();
    assert_todo_config(&newer_config);
    assert(read_value(2)==newer_broadcast);
    assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast)));
    lite_store_process(); assert(io_pending && !erase_pending); finish_io();
    lite_store_process(); assert(io_pending && erase_pending && flash+address==old_page); finish_io();
    reboot();
    assert_todo_config(&newer_config);
    assert(read_value(2)==newer_broadcast);
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast))); finish(); reboot();
    assert_todo_config(&newer_config);
    assert(read_value(2)==new_broadcast);

    /* Rollback can change a setting after either the first snapshot or a
     * later update was torn. The changed record may need a new location. */
    epd_config_t latest_config=newer_config;
    latest_config.mosi_pin=24;
    uint32_t torn_updates[2048];
    const struct { bool first_snapshot; unsigned words; } interruptions[] = {
        {true,2U}, {true,8U}, {false,1U}, {false,6U},
    };
    for (unsigned attempt=0;attempt<sizeof(interruptions)/sizeof(interruptions[0]);++attempt) {
        bool first_snapshot=interruptions[attempt].first_snapshot;
        unsigned prefix=interruptions[attempt].words;
        memcpy(flash,first_snapshot ? baseline : rollback_changes,sizeof(rollback_changes)); reboot();
        assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast)));
        lite_store_process(); assert(io_pending && !erase_pending && count>prefix);
        for (unsigned i=0;i<prefix;++i) flash_words[address/4+i]&=source[i];
        uint8_t *changed_config=first_snapshot ? new_record : later_config;
        inline_record(changed_config,1,&latest_config,sizeof(latest_config));
        changed_config[2]=first_snapshot ? 2U : 3U;
        store_word(changed_config+12,payload_crc(changed_config,12));
        memcpy(torn_updates,flash,sizeof(torn_updates));

        /* Cut power while clearing the gap, committing it, appending the
         * newer records and erasing the original page. */
        for (unsigned cut=0;cut<6;++cut) for (unsigned partial=0;partial<=6;++partial) {
            memcpy(flash,torn_updates,sizeof(torn_updates)); reboot();
            assert_todo_config(&latest_config);
            assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast)));
            for (unsigned step=0;step<cut && lite_store_busy();++step) {
                lite_store_process(); if(io_pending) finish_io();
            }
            lite_store_process();
            if (io_pending && erase_pending) memset(flash+address,0xFF,partial*512U);
            else if (io_pending) {
                for (unsigned i=0;i<partial && i<count;++i) flash_words[address/4+i]&=source[i];
                if (partial<count) flash_words[address/4+partial]&=source[partial]|0xFFFF0000U;
            }
            reboot();
            assert_todo_config(&latest_config);
            assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
            assert_payload(LITE_CALENDAR_TYPE,calendar,sizeof(calendar));
            assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast))); finish(); reboot();
            assert_todo_config(&latest_config);
            assert(read_value(2)==new_broadcast);
            assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
        }
    }

    /* Earlier development images could also occupy the recovery area. If
     * neither page has room, report failure and leave the only copy readable. */
    memcpy(flash,baseline,8192);
    unsigned config_bytes=record_bytes(source_page+16);
    next=inline_record(source_page+16+config_bytes,4,holiday,sizeof(holiday));
    inline_record(next,4,holiday,sizeof(holiday));
    reboot();
    assert(lite_store_write(2,&new_broadcast,sizeof(new_broadcast)));
    lite_store_process();
    bool ok=true;
    assert(!io_pending && lite_store_take_result(NULL,&ok,NULL,NULL) && !ok);
    reboot();
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    assert_payload(4,holiday,sizeof(holiday));
    assert(read_value(2)==old_broadcast);
}
static void test_inline_todo_migration(void) {
    memset(flash,0xFF,8192);
    store_word(flash,0x314E544CU); /* LTN1 page header */
    store_word(flash+4,1); store_word(flash+8,1); store_word(flash+12,0);
    uint8_t todo[23]={13};
    uint32_t holiday=2028;
    uint8_t *next=inline_record(flash+16,1,&todo_config,sizeof(todo_config));
    next=inline_record(next,LITE_TODO_TYPE,todo,sizeof(todo));
    inline_record(next,4,&holiday,sizeof(holiday));
    reboot(); assert_todo_config(&todo_config);
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    assert(lite_store_migrate());
    lite_store_process(); assert(io_pending && erase_pending); finish_io();
    reboot(); /* Interrupted migration leaves the original page available. */
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    assert(lite_store_migrate()); finish(); reboot();
    assert(!lite_store_migrate()); assert_todo_config(&todo_config);
    assert_payload(LITE_TODO_TYPE,todo,sizeof(todo));
    const uint8_t *records[OLD_750_TYPES]={0};
    legacy_scan_750(newest_page(),records);
    epd_config_t fallback=todo_config;
    fallback.display_mode=MODE_CALENDAR;
    assert(records[0] && !memcmp(records[0]+RECORD_HEAD,&fallback,sizeof(fallback)));
    assert(records[3] && resource_decode_u32(records[3]+RECORD_HEAD)==holiday);
}
#else
static void test_legacy_todo_mask(void) {
    memset(flash,0xFF,8192); reboot();
    uint8_t todo[343]={85,1,'T','O','D','O',4,80,4,0,4,9};
    const uint8_t flags[]={TODO_ITEM_PERMANENT,0,TODO_ITEM_COMPLETED,TODO_ITEM_PERMANENT|TODO_ITEM_COMPLETED};
    for (unsigned i=0;i<4U;++i) {
        uint8_t *record=todo+18U+i*80U;
        record[0]=(uint8_t)(i+1U);
        if (!(flags[i]&TODO_ITEM_PERMANENT)) { record[4]=10; record[8]=30; }
        record[12]=flags[i]; record[13]=1; record[14]='A';
    }
    assert(lite_store_write(LITE_TODO_TYPE,todo,sizeof(todo))); finish(); reboot();
    uint8_t *header=flash+16, *legacy=header+20;
    assert(header[0]==LITE_TODO_TYPE && header[6]==2);
    assert(legacy[30]==TODO_ITEM_PERMANENT && legacy[110]==TODO_ITEM_COMPLETED);
    assert(legacy[190]==TODO_ITEM_COMPLETED && legacy[270]==flags[3]);
    assert(resource_decode_u32(header+8)==payload_crc(legacy,sizeof(todo)));
    assert(resource_decode_u32(header+12)==payload_crc(header,12));
    uint16_t length;
    uint32_t crc;
    const uint8_t *saved=lite_store_view(LITE_TODO_TYPE,&length,NULL,&crc);
    assert(saved && length==sizeof(todo) && !memcmp(saved,todo,length) && crc==payload_crc(todo,length));

    /* Pre-existing unmasked timed records get the same legacy view on boot. */
    memcpy(legacy,todo,sizeof(todo));
    header[6]=0;
    store_word(header+8,payload_crc(todo,sizeof(todo)));
    store_word(header+12,payload_crc(header,12));
    reboot(); assert(lite_store_migrate()); finish(); reboot();
    uint8_t readback[sizeof(todo)];
    assert(lite_store_read(LITE_TODO_TYPE,readback,sizeof(readback),&length,NULL,&crc));
    assert(length==sizeof(todo) && !memcmp(readback,todo,length) && crc==payload_crc(todo,length));
    assert(!lite_store_migrate());
}
#endif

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
    test_idle_policy_record();
    test_legacy_rollback();
    test_inline_calendar_migration();
#if LITE_STORE_TODO_FOOTER
    test_todo_rollback();
    test_overlapping_rollback();
    test_inline_todo_migration();
#else
    test_legacy_todo_mask();
#endif
    puts("PASS: lite A/B store, busy/error, compaction, reset recovery, tombstones and legacy rollback");
    return 0;
}
