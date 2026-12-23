#include "lite_holiday.h"
#include "epd_features.h"
#include "epd_ext_protocol.h"
#include "lite_holiday_transfer.h"
#include "lite_nvm.h"
#include "resource_store.h"
#include "calendar_resources.h"
#include "Lunar.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#if EPD_FEATURE_LITE_TODO
#include "lite_personal.h"
#include "todo_items.h"
#endif

static uint32_t flash[2048];
static const uint32_t *source;
static uint32_t address, words, now=100, generation=7;
static bool pending, erasing, failed, finished, success;
static uint8_t owner;
static uint32_t revision, checksum;
static unsigned submissions, erases;
static unsigned write_io(uint32_t off,const uint32_t *p,uint32_t count) {
    assert(!pending && off%4==0 && off+count*4<=8192);
    address=off; source=p; words=count; pending=true; erasing=false; return 0;
}
static unsigned erase_io(uint32_t page) {
    assert(!pending && page<2); ++erases; address=page*4096; pending=erasing=true; return 0;
}
bool lite_nvm_submit(uint8_t type,const void *p,uint16_t n) {
    if(owner || !lite_store_write(type,p,n)) return false;
    owner=type; ++submissions; return true;
}
bool lite_nvm_take(uint8_t type,bool *ok,uint32_t *rev,uint32_t *crc) {
    if(owner!=type || !finished) return false;
    *ok=success; *rev=revision; *crc=checksum; owner=0; finished=false; return true;
}
static uint32_t crc32(const uint8_t *p,unsigned n) { return ~resource_crc32(UINT32_MAX,p,n); }
static uint16_t crc16(const uint8_t *p,unsigned n) {
    uint16_t c=0xFFFF;
    while(n--) { c^=(uint16_t)*p++<<8; for(unsigned b=0;b<8;b++) c=(c&0x8000)?(uint16_t)((c<<1)^0x1021):(uint16_t)(c<<1); }
    return c;
}
static void put16(uint8_t *p,unsigned n) { p[0]=n;p[1]=n>>8; }
static unsigned u16(const uint8_t *p) { return p[0]|(p[1]<<8); }
static void pump(void) {
    lite_store_process();
    if(pending) {
        assert(!lite_store_stage_acquire()); /* immutable I/O source */
        if(!failed) {
            if(erasing) memset((uint8_t *)flash+address,0xFF,4096);
            else for(unsigned i=0;i<words;i++) {
                assert((flash[address/4+i]&source[i])==source[i]);
                flash[address/4+i]&=source[i];
            }
        }
        pending=false; lite_store_event(!failed); failed=false;
    }
    if(owner && !finished) finished=lite_store_take_result(NULL,&success,&revision,&checksum);
}
static uint8_t blob[20], response[LITE_HOLIDAY_REPLY_BYTES], command[244];
static uint8_t command_reply(uint16_t length) {
    return lite_holiday_command(command, length, now, response, sizeof(response));
}
static void make_blob(unsigned ordinal,bool work) {
    memset(blob,0,sizeof(blob)); memcpy(blob,"HOL1",4);blob[4]=1;
    put16(blob+6,2027);put16(blob+8,2);put16(blob+10,20);
    put16(blob+16,ordinal|(work?512:0));put16(blob+18,365);
    resource_put_u32(blob+12,crc32(blob+16,4));
}
static void request(unsigned op,unsigned token) {
    command[0]=0x27;command[1]=op;command[2]=3;command[3]=1;command[4]=token;
}
static void begin(unsigned token) {
    request(2,token);put16(command+5,u16(blob+6));put16(command+7,2);put16(command+9,20);
    resource_put_u32(command+11,crc32(blob,20));
    assert(command_reply(15)==7 && response[4]==RS_OK);
}
static unsigned data(unsigned token,unsigned offset,unsigned length) {
    request(3,token);put16(command+5,offset);command[7]=length;
    memcpy(command+10,blob+offset,length);put16(command+8,crc16(command+10,length));
    return command_reply(10+length);
}
static void upload(unsigned token) {
    begin(token);
    assert(data(token,0,10)==7 && u16(response+5)==10);
    assert(data(token,0,10)==7 && u16(response+5)==10); /* duplicate */
    assert(data(token,10,10)==7 && u16(response+5)==20);
    request(4,token);assert(!command_reply(5));
}
static void complete(bool expected) {
    bool changed=false; unsigned count=100, n=0;
    while(count-- && !(n=lite_holiday_process(now,response,&changed))) pump();
    assert(count && response[1]==4 && changed==expected);
    assert(n==(expected?13:5) && response[4]==(expected?RS_OK:RS_IO));
}
static void send(unsigned length) { lite_holiday_receive(command,length,generation); }
static unsigned reply(void) {
    uint16_t n;uint32_t gen;const uint8_t *p=lite_holiday_reply(&n,&gen);
    if(n) { assert(gen==generation);memcpy(response,p,n);lite_holiday_reply_sent(); }
    return n;
}
#if EPD_FEATURE_LITE_TODO
static void personal_upload(uint8_t record, uint8_t token, const uint8_t *payload, uint16_t size)
{
    request(2, token); command[2] = record;
    memset(command + 5, 0, 4);
    put16(command + 9, size);
    resource_put_u32(command + 11, crc32(payload, size));
    assert(command_reply(15) == 7);
    assert(response[2] == record && response[4] == RS_OK);
    request(3, token); command[2] = record;
    put16(command + 5, 0);
    command[7] = size;
    put16(command + 8, crc16(payload, size));
    memcpy(command + 10, payload, size);
    assert(command_reply(size + 10) == 7);
    request(4, token); command[2] = record;
    assert(!command_reply(5));
    complete(true);
    assert(response[2] == record && resource_get_u32(response + 9) == crc32(payload, size));
}

static void personal_scenario(const lite_store_io_t *io)
{
#if EPD_FEATURE_LITE_ANNOTATIONS
    request(0, 20); command[2] = EPD_EXT_RECORD_ANNOTATIONS;
    assert(command_reply(5) == 13 && response[4] == RS_OK);
    assert(u16(response + 5) == LITE_ANNO_MAX && u16(response + 7) == 0);
    command[3] = EPD_EXT_PERSONAL_READ_SCHEMA;
    assert(command_reply(5) == 14 && response[4] == RS_OK);
    assert(u16(response + 5) == LITE_ANNO_MAX && (response[13] & EPD_ANNOTATION_STATUS_NATIVE_BITMAPS));

    uint8_t annotation[54] = {32, 0, 'A','N','N','O',1,16,1,0};
    put16(annotation + 18, 2026);
    annotation[20] = 11; annotation[21] = 21; annotation[22] = 1; annotation[23] = 3;
    annotation[24] = 0xe4; annotation[25] = 0xb8; annotation[26] = 0xad;
    assert(!lite_personal_valid(LITE_ANNO_TYPE, annotation, sizeof(annotation) - 20));
    put16(annotation + 34, 0x4e2d);
    assert(lite_personal_valid(LITE_ANNO_TYPE, annotation, sizeof(annotation)));
    personal_upload(EPD_EXT_RECORD_ANNOTATIONS, 21, annotation, sizeof(annotation));
    uint8_t native_annotation[68] = {0};
    memcpy(native_annotation, annotation, sizeof(annotation));
    native_annotation[10] = 1;
    assert(!lite_personal_valid(LITE_ANNO_TYPE, native_annotation, sizeof(native_annotation) - 1));
    assert(lite_personal_valid(LITE_ANNO_TYPE, native_annotation, sizeof(native_annotation)));
    personal_upload(EPD_EXT_RECORD_ANNOTATIONS, 23, native_annotation, sizeof(native_annotation));
#endif

    uint8_t resident[103] = {101, 0, 'T','O','D','O',4,80,1,0,5,9};
    resident[18] = 1; resident[30] = 1; resident[31] = 4; memcpy(resident + 32, "Test", 4);
    personal_upload(EPD_EXT_RECORD_TODO, 22, resident, sizeof(resident));
    uint32_t resident_selection = lite_personal_todo_selection(1200, false);
    assert(resident_selection && lite_personal_todo_selection(1200, true) == resident_selection);

    uint8_t todo[183] = {181, 0, 'T','O','D','O',4,80,2,0,2,9};
    memcpy(todo + 18, resident + 18, 80);
    uint8_t *record = todo + 98;
    record[0] = 2; record[13] = 4; memcpy(record + 14, "Call", 4);
    assert(!lite_personal_valid(LITE_TODO_TYPE, todo, sizeof(todo)));
    resource_put_u32(record + 4, 1200);
    resource_put_u32(record + 8, 1800);
    uint8_t *timing = todo + sizeof(todo) - 5;
    put16(timing + 1, 1441);
    assert(!lite_personal_valid(LITE_TODO_TYPE, todo, sizeof(todo)));
    put16(timing + 1, 10);
    put16(timing + 3, 5);
    assert(lite_personal_valid(LITE_TODO_TYPE, todo, sizeof(todo)));
    personal_upload(EPD_EXT_RECORD_TODO, 24, todo, sizeof(todo));
    lite_store_init(io);

    assert(lite_personal_todo_selection(1200, false) == resident_selection);
    assert(lite_personal_todo_selection(599, true) == resident_selection);
    assert(todo_next_check == 600U);
    uint32_t upcoming = lite_personal_todo_selection(600, true);
    uint32_t active = lite_personal_todo_selection(1200, true);
    uint32_t expired = lite_personal_todo_selection(1800, true);
    assert(upcoming != resident_selection && active != upcoming && expired != active);
    assert(lite_personal_todo_selection(1199, true) == upcoming);
    assert(todo_next_check == 1200U);
    assert(lite_personal_todo_selection(1799, true) == active);
    assert(todo_next_check == 1800U);
    assert(lite_personal_todo_selection(2099, true) == expired);
    assert(todo_next_check == 2100U);
    assert(lite_personal_todo_selection(2100, true) == resident_selection);

    request(0, 23); command[2] = EPD_EXT_RECORD_TODO;
    assert(command_reply(5) == 13);
    assert(u16(response + 5) == LITE_TODO_MAX && u16(response + 7) == sizeof(todo));

    const uint16_t mtu_payloads[] = {20, 37, 244};
    for (unsigned i = 0; i < sizeof(mtu_payloads) / sizeof(*mtu_payloads); ++i) {
        uint16_t mtu_payload = mtu_payloads[i];
        uint16_t reply_limit = mtu_payload < sizeof(response) ? mtu_payload : sizeof(response);
        command[3] = EPD_EXT_PERSONAL_READ_SCHEMA;
        for (unsigned offset = 0; offset < sizeof(todo);) {
            put16(command + 5, offset);
            send(7);
            assert(!lite_holiday_transfer_process(now, mtu_payload));
            unsigned size = reply();
            unsigned remaining = sizeof(todo) - offset;
            unsigned bytes = reply_limit - 9;
            if (bytes > remaining) bytes = remaining;
            assert(response[4] == RS_OK && size == 9 + bytes);
            assert(u16(response + 5) == offset && u16(response + 7) == sizeof(todo));
            assert(!memcmp(response + 9, todo + offset, bytes));
            offset += bytes;
        }
    }
    command[3] = EPD_EXT_SCHEMA_V1;
    put16(command + 5, 0);
    send(7);
    assert(!lite_holiday_transfer_process(now, 244));
    assert(reply() == 20 && !memcmp(response + 9, todo, 11));

    uint16_t length;
#if EPD_FEATURE_LITE_ANNOTATIONS
    const uint8_t *saved_annotation = lite_personal_data(LITE_ANNO_TYPE, &length);
    assert(saved_annotation && length == 32 && !memcmp(saved_annotation, native_annotation + 2, length));
#endif
    const uint8_t *saved = lite_personal_data(LITE_TODO_TYPE, &length);
    assert(saved && length == sizeof(todo) - 2 && !memcmp(saved, todo + 2, length));

    todo[10] = 1;
    personal_upload(EPD_EXT_RECORD_TODO, 25, todo, sizeof(todo));
    assert(lite_personal_todo_selection(1200, true) == resident_selection);
}
#endif
static void calendar_stage(uint8_t token, const uint8_t *bytes, uint16_t length)
{
    request(2, token);
    command[2] = EPD_EXT_RECORD_CALENDAR;
    memset(command + 5, 0, 4);
    put16(command + 9, length);
    resource_put_u32(command + 11, crc32(bytes, length));
    assert(command_reply(15) == 7 && response[4] == RS_OK);
    for (uint16_t offset = 0; offset < length; offset += 10U) {
        uint16_t count = length - offset;
        if (count > 10U) count = 10U;
        request(3, token);
        command[2] = EPD_EXT_RECORD_CALENDAR;
        put16(command + 5, offset);
        command[7] = count;
        put16(command + 8, crc16(bytes + offset, count));
        memcpy(command + 10, bytes + offset, count);
        assert(command_reply(10 + count) == 7 && u16(response + 5) == offset + count);
    }
    request(4, token);
    command[2] = EPD_EXT_RECORD_CALENDAR;
}

static void calendar_scenario(const lite_store_io_t *io)
{
    /* 2030 alone, with the preceding 2029 lunar year for dates before Spring Festival. */
    uint8_t bytes[18] = {0};
    put16(bytes, 2030);
    put16(bytes + 2, 2030);
    resource_put_u32(bytes + 4, 6822U | (77UL << 17)); /* 2029-02-13 */
    resource_put_u32(bytes + 11, 2900U | (67UL << 17)); /* 2030-02-03 */
    bytes[15] = 156; bytes[16] = 162; bytes[17] = 152;

    struct Lunar_Date lunar;
    uint8_t term;
    LUNAR_SolarToLunar(&lunar, 2030, 2, 3);
    assert(!lunar.Year && !GetJieQi(2030, 4, 5, &term));
    request(0, 30);
    assert(command_reply(5) == 20 && (response[19] & EPD_HOLIDAY_STATUS_CALENDAR_SYNC));
    bytes[13] ^= 2U; /* An in-range Spring Festival date inconsistent with the previous months. */
    calendar_stage(31, bytes, sizeof(bytes));
    assert(command_reply(5) == 5 && response[4] == RS_INVALID);
    lite_holiday_cancel();
    bytes[13] ^= 2U;
    calendar_stage(32, bytes, sizeof(bytes));
    assert(!command_reply(5));
    complete(true);
    assert(response[2] == EPD_EXT_RECORD_CALENDAR);
    lite_store_init(io);
    assert(calendar_resources_year_max() == 2030);
    LUNAR_SolarToLunar(&lunar, 2030, 2, 2);
    assert(lunar.Year == 2029 && lunar.Month == 12 && lunar.Date == 30);
    LUNAR_SolarToLunar(&lunar, 2030, 2, 3);
    assert(lunar.Year == 2030 && lunar.Month == 1 && lunar.Date == 1);
    assert(GetJieQi(2030, 4, 5, &term) && term == 5);
    assert(!GetJieQi(2031, 1, 1, &term));
    LUNAR_SolarToLunar(&lunar, 2026, 2, 17);
    assert(lunar.Year == 2026 && lunar.Month == 1 && lunar.Date == 1);
    assert(calendar_lite_supports_year(2029) && calendar_lite_supports_year(2030));
    bool work;
    assert(calendar_resource_holiday(2027, 1, 7, &work) && work);
    request(0, 33); command[2] = EPD_EXT_RECORD_CALENDAR;
    assert(command_reply(5) == 13 && u16(response + 7) == sizeof(bytes));
    assert(resource_get_u32(response + 9) == crc32(bytes, sizeof(bytes)));
    put16(command + 5, 11);
    assert(command_reply(7) == 16 && !memcmp(response + 9, bytes + 11, 7));
    unsigned before = submissions;
    calendar_stage(34, bytes, sizeof(bytes));
    assert(command_reply(5) == 13 && response[4] == RS_OK && submissions == before);
}

static void calendar_capacity_scenario(const lite_store_io_t *io)
{
    uint8_t bytes[LITE_CALENDAR_MAX] = {0};
    const uint16_t first = 2033, last = first + LITE_CALENDAR_MAX_YEARS - 1U;
    put16(bytes, first);
    put16(bytes + 2, last);
    unsigned spring = 47U;
    /* Synthetic, consecutive 354/384-day lunar years exercise the size limit. */
    for (uint16_t year = first - 1U; year <= last; ++year) {
        bool leap_month = spring <= 32U;
        unsigned date = spring <= 31U ? 32U + spring : 64U + spring - 31U;
        unsigned months = leap_month ? (1U << 13) | 0xFE0U : 0xFC0U;
        resource_put_u32(bytes + 4U + 7U * (year - first + 1U), ((uint32_t)date << 17) | months);
        spring += (leap_month ? 384U : 354U) - 365U - is_leap(year);
    }
    calendar_stage(35, bytes, sizeof(bytes));
    assert(!command_reply(5));
    complete(true);
    request(2, 36); command[2] = EPD_EXT_RECORD_CALENDAR;
    memset(command + 5, 0, 10);
    put16(command + 9, sizeof(bytes) + 7U);
    assert(command_reply(15) == 5 && response[4] == RS_INVALID && !lite_store_busy());

    unsigned before = erases;
    for (unsigned i = 0; i < 155U; ++i) {
        uint8_t config[14] = {(uint8_t)i};
        assert(lite_nvm_submit(1, config, sizeof(config)));
        unsigned limit = 100U;
        while (!finished && limit--) pump();
        assert(limit && lite_nvm_take(1, &success, &revision, &checksum) && success);
    }
    assert(erases > before);
    lite_store_init(io);
    uint16_t length;
    const uint8_t *saved = lite_store_view(LITE_CALENDAR_TYPE, &length, NULL, NULL);
    assert(saved && length == sizeof(bytes) && !memcmp(saved, bytes, length));
    assert(calendar_lite_supports_year(first) && calendar_lite_supports_year(last));
    assert(!calendar_lite_supports_year(first - 1U) && !calendar_lite_supports_year(last + 1U));
}

int main(void) {
    memset(flash,0xFF,sizeof(flash));
    const lite_store_io_t io={(const uint8_t *)flash,write_io,erase_io};lite_store_init(&io);
    make_blob(1,true);assert(lite_holiday_validate(blob,20));
    assert(calendar_resources_init());
    bool builtin_work=true;assert(calendar_resource_holiday(2026,1,1,&builtin_work) && !builtin_work);
    blob[18]=0;assert(!lite_holiday_validate(blob,20));make_blob(1,true);
    bool work=false;assert(lite_holiday_lookup(2027,1,1,&work)==-1);
    begin(1);assert(data(1,10,10)==5 && response[4]==RS_INVALID); /* gap */
    assert(data(1,0,10)==7);command[10]^=1;put16(command+8,crc16(command+10,10));
    assert(command_reply(20)==5); /* conflicting retry */
    now+=30;bool changed;assert(!lite_holiday_process(now,response,&changed));
    assert(!lite_store_busy()); /* expired lease */
    upload(2);assert(!lite_holiday_process(now,response,&changed));complete(true);
    assert(lite_holiday_lookup(2027,1,1,&work)==1 && work);
    assert(lite_holiday_lookup(2027,1,2,&work)==0);
    assert(calendar_resource_holiday(2027,1,1,&work) && work);
    assert(!calendar_resource_holiday(2027,1,2,&work));
    assert(calendar_resource_holiday(2026,1,1,&work) && !work);
    assert(lite_holiday_lookup(2026,1,1,&work)==-1);
    request(4,2);assert(command_reply(5)==13); /* durable idempotence */
    assert(!owner && !lite_store_busy());
    request(0,3);assert(command_reply(5)==20 && u16(response+11)==20);
    uint8_t readback[20];
    for(unsigned offset=0;offset<20;) {
        put16(command+5,offset);unsigned n=command_reply(7);
        assert(n<=20 && n>9 && u16(response+5)==offset && u16(response+7)==20);
        memcpy(readback+offset,response+9,n-9);offset+=n-9;
    }
    assert(!memcmp(readback,blob,20));
    make_blob(2,false);upload(4);failed=true;complete(false);
    assert(lite_holiday_lookup(2027,1,1,&work)==1 && work); /* failed commit keeps old table */
    for(unsigned i=0;i<110;i++) { make_blob(2,i%2!=0);upload(5);complete(true); }
    make_blob(2,false);upload(5);complete(true);
    lite_store_init(&io);assert(lite_holiday_lookup(2027,1,2,&work)==1 && !work); /* compaction/reboot */
    lite_holiday_cancel();
    request(0,6);send(5);assert(!lite_holiday_transfer_process(now,20));
    /* A queued BUSY response cannot replace the accepted GET, even if HVX stalls. */
    request(0,7);send(5);assert(!lite_holiday_transfer_process(now,20));
    assert(reply()==20 && response[3]==6);assert(reply()==5 && response[3]==7 && response[4]==RS_BUSY);
    make_blob(3,true);upload(8); /* inject its completion into the broker */
    complete(true);lite_holiday_cancel();
    /* Real broker COMMIT, disconnect while Flash is pending, then reconnect. */
    make_blob(4,true);begin(9);assert(data(9,0,20)==7);request(4,9);send(5);
    assert(!lite_holiday_transfer_process(now,20) && !reply());
    lite_holiday_disconnected();generation++;
    assert(!lite_holiday_transfer_process(now,20));
    request(0,10);send(5);lite_holiday_transfer_process(now,20);
    assert(reply()==5 && response[4]==RS_BUSY);
    unsigned limit=100;bool updated=false;
    while(owner && limit--) { pump();updated|=lite_holiday_transfer_process(now,20); }
    assert(limit && updated && !reply()); /* old ACK is never sent to new generation */
    request(4,9);send(5);lite_holiday_transfer_process(now,20);
    assert(reply()==5 && response[4]==RS_INVALID); /* old token cache cleared */
    request(0,11);send(5);lite_holiday_transfer_process(now,20);
    assert(reply()==20 && response[4]==RS_OK);
    /* A complete override suppresses built-in rows absent from its own year. */
    make_blob(3,true);put16(blob+6,2026);upload(12);complete(true);
    assert(!calendar_resource_holiday(2026,1,1,&work));
    assert(calendar_resource_holiday(2026,1,3,&work) && work);
    /* New token/same content: durable ACK without Flash or calendar refresh. */
    unsigned before=submissions;
    begin(13);assert(data(13,0,20)==7);request(4,13);send(5);
    assert(!lite_holiday_transfer_process(now,20));
    assert(reply()==13 && response[4]==RS_OK && submissions==before && !lite_store_busy());
    /* An unsent BEGIN ACK must not hold the staging lease past its deadline. */
    request(2,14);put16(command+5,2026);put16(command+7,2);put16(command+9,20);
    resource_put_u32(command+11,crc32(blob,20));send(15);
    assert(!lite_holiday_transfer_process(now,20) && lite_store_busy());
    assert(lite_holiday_transfer_busy());
    now+=31;assert(!lite_holiday_transfer_process(now,20) && !lite_store_busy());
    assert(reply()==7 && response[3]==14); /* old ACK remains immutable */
    /* COMMIT finishes even if a subsequent BUSY reply cannot be notified. */
    make_blob(5,true);begin(15);assert(data(15,0,20)==7);request(4,15);send(5);
    assert(!lite_holiday_transfer_process(now,20));
    request(0,16);send(5);assert(!lite_holiday_transfer_process(now,20));
    limit=100;updated=false;
    while(owner && limit--) { pump();updated|=lite_holiday_transfer_process(now,20); }
    assert(limit && !owner && updated && !lite_store_busy());
    /* Another owner can write before the deferred COMMIT ACK is consumed. */
    uint8_t other=1;assert(lite_nvm_submit(5,&other,1));
    assert(reply()==5 && response[3]==16 && response[4]==RS_BUSY);
    assert(!lite_holiday_transfer_process(now,20));
    assert(reply()==13 && response[3]==15 && response[4]==RS_OK);
    assert(!lite_holiday_transfer_busy());
    limit=100;while(!finished && limit--) pump();
    assert(limit && lite_nvm_take(5,&success,&revision,&checksum));
    /* A completion deferred behind HVX must be dropped on reconnect too. */
    make_blob(6,true);begin(17);assert(data(17,0,20)==7);request(4,17);send(5);
    assert(!lite_holiday_transfer_process(now,20));
    request(0,18);send(5);lite_holiday_transfer_process(now,20);
    limit=100;while(owner && limit--) { pump();lite_holiday_transfer_process(now,20); }
    assert(limit && !owner);
    lite_holiday_disconnected();++generation;lite_holiday_transfer_process(now,20);
    assert(!reply());request(4,17);send(5);lite_holiday_transfer_process(now,20);
    assert(reply()==5 && response[4]==RS_INVALID);
    /* CCCD off cancels within the SAME connection generation. An accepted
     * COMMIT remains durable, with no undeliverable ACK holding idle busy. */
    make_blob(7,true);begin(19);assert(data(19,0,20)==7);request(4,19);send(5);
    assert(!lite_holiday_transfer_process(now,20) && owner);
    lite_holiday_disconnected();lite_holiday_transfer_process(now,20);
    limit=100;updated=false;
    while(owner && limit--) { pump();updated|=lite_holiday_transfer_process(now,20); }
    assert(limit && updated && !reply() && !lite_holiday_transfer_busy());
    assert(calendar_resource_holiday(2027,1,7,&work) && work);
    request(0,20);send(5);lite_holiday_transfer_process(now,20);
    assert(reply()==20 && response[3]==20 && response[4]==RS_OK);
    assert(response[19] & EPD_HOLIDAY_STATUS_IDLE_TIMEOUT);
    assert(!(response[19] & (EPD_HOLIDAY_STATUS_TODO_16PX | EPD_HOLIDAY_STATUS_TODO_CALENDAR_FONT |
                             EPD_HOLIDAY_STATUS_TODO_FONT_UPLOAD)));
    assert(!!(response[19] & EPD_HOLIDAY_STATUS_TODO_COUNTS) == EPD_FEATURE_LITE_TODO);
#if EPD_FEATURE_LITE_TODO
    assert(response[19] & EPD_HOLIDAY_STATUS_TIMED_TODO);
    personal_scenario(&io);
#endif
    calendar_scenario(&io);
    calendar_capacity_scenario(&io);
    puts("PASS: holiday framing/CRC/retries, leased staging, durable ACK, failures, compaction, MTU20, disconnect/CCCD");
}
