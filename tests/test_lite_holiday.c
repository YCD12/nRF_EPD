#include "lite_holiday.h"
#include "lite_holiday_transfer.h"
#include "lite_nvm.h"
#include "resource_store.h"
#include "calendar_resources.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static uint32_t flash[2048];
static const uint32_t *source;
static uint32_t address, words, now=100, generation=7;
static bool pending, erasing, failed, finished, success;
static uint8_t owner;
static uint32_t revision, checksum;
static unsigned submissions;
static unsigned write_io(uint32_t off,const uint32_t *p,uint32_t count) {
    assert(!pending && off%4==0 && off+count*4<=8192);
    address=off; source=p; words=count; pending=true; erasing=false; return 0;
}
static unsigned erase_io(uint32_t page) {
    assert(!pending && page<2); address=page*4096; pending=erasing=true; return 0;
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
static uint8_t blob[20], response[20], command[244];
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
    assert(lite_holiday_command(command,15,now,response)==7 && response[4]==RS_OK);
}
static unsigned data(unsigned token,unsigned offset,unsigned length) {
    request(3,token);put16(command+5,offset);command[7]=length;
    memcpy(command+10,blob+offset,length);put16(command+8,crc16(command+10,length));
    return lite_holiday_command(command,10+length,now,response);
}
static void upload(unsigned token) {
    begin(token);
    assert(data(token,0,10)==7 && u16(response+5)==10);
    assert(data(token,0,10)==7 && u16(response+5)==10); /* duplicate */
    assert(data(token,10,10)==7 && u16(response+5)==20);
    request(4,token);assert(!lite_holiday_command(command,5,now,response));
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
    assert(lite_holiday_command(command,20,now,response)==5); /* conflicting retry */
    now+=30;bool changed;assert(!lite_holiday_process(now,response,&changed));
    assert(!lite_store_busy()); /* expired lease */
    upload(2);assert(!lite_holiday_process(now,response,&changed));complete(true);
    assert(lite_holiday_lookup(2027,1,1,&work)==1 && work);
    assert(lite_holiday_lookup(2027,1,2,&work)==0);
    assert(calendar_resource_holiday(2027,1,1,&work) && work);
    assert(!calendar_resource_holiday(2027,1,2,&work));
    assert(calendar_resource_holiday(2026,1,1,&work) && !work);
    assert(lite_holiday_lookup(2026,1,1,&work)==-1);
    request(4,2);assert(lite_holiday_command(command,5,now,response)==13); /* durable idempotence */
    assert(!owner && !lite_store_busy());
    request(0,3);assert(lite_holiday_command(command,5,now,response)==20 && u16(response+11)==20);
    uint8_t readback[20];
    for(unsigned offset=0;offset<20;) {
        put16(command+5,offset);unsigned n=lite_holiday_command(command,7,now,response);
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
    request(0,6);send(5);assert(!lite_holiday_transfer_process(now));
    /* A queued BUSY response cannot replace the accepted GET, even if HVX stalls. */
    request(0,7);send(5);assert(!lite_holiday_transfer_process(now));
    assert(reply()==20 && response[3]==6);assert(reply()==5 && response[3]==7 && response[4]==RS_BUSY);
    make_blob(3,true);upload(8); /* inject its completion into the broker */
    complete(true);lite_holiday_cancel();
    /* Real broker COMMIT, disconnect while Flash is pending, then reconnect. */
    make_blob(4,true);begin(9);assert(data(9,0,20)==7);request(4,9);send(5);
    assert(!lite_holiday_transfer_process(now) && !reply());
    lite_holiday_disconnected();generation++;
    assert(!lite_holiday_transfer_process(now));
    request(0,10);send(5);lite_holiday_transfer_process(now);
    assert(reply()==5 && response[4]==RS_BUSY);
    unsigned limit=100;bool updated=false;
    while(owner && limit--) { pump();updated|=lite_holiday_transfer_process(now); }
    assert(limit && updated && !reply()); /* old ACK is never sent to new generation */
    request(4,9);send(5);lite_holiday_transfer_process(now);
    assert(reply()==5 && response[4]==RS_INVALID); /* old token cache cleared */
    request(0,11);send(5);lite_holiday_transfer_process(now);
    assert(reply()==20 && response[4]==RS_OK);
    /* A complete override suppresses built-in rows absent from its own year. */
    make_blob(3,true);put16(blob+6,2026);upload(12);complete(true);
    assert(!calendar_resource_holiday(2026,1,1,&work));
    assert(calendar_resource_holiday(2026,1,3,&work) && work);
    /* New token/same content: durable ACK without Flash or calendar refresh. */
    unsigned before=submissions;
    begin(13);assert(data(13,0,20)==7);request(4,13);send(5);
    assert(!lite_holiday_transfer_process(now));
    assert(reply()==13 && response[4]==RS_OK && submissions==before && !lite_store_busy());
    /* An unsent BEGIN ACK must not hold the staging lease past its deadline. */
    request(2,14);put16(command+5,2026);put16(command+7,2);put16(command+9,20);
    resource_put_u32(command+11,crc32(blob,20));send(15);
    assert(!lite_holiday_transfer_process(now) && lite_store_busy());
    assert(lite_holiday_transfer_busy());
    now+=31;assert(!lite_holiday_transfer_process(now) && !lite_store_busy());
    assert(reply()==7 && response[3]==14); /* old ACK remains immutable */
    /* COMMIT finishes even if a subsequent BUSY reply cannot be notified. */
    make_blob(5,true);begin(15);assert(data(15,0,20)==7);request(4,15);send(5);
    assert(!lite_holiday_transfer_process(now));
    request(0,16);send(5);assert(!lite_holiday_transfer_process(now));
    limit=100;updated=false;
    while(owner && limit--) { pump();updated|=lite_holiday_transfer_process(now); }
    assert(limit && !owner && updated && !lite_store_busy());
    /* Another owner can write before the deferred COMMIT ACK is consumed. */
    uint8_t other=1;assert(lite_nvm_submit(5,&other,1));
    assert(reply()==5 && response[3]==16 && response[4]==RS_BUSY);
    assert(!lite_holiday_transfer_process(now));
    assert(reply()==13 && response[3]==15 && response[4]==RS_OK);
    assert(!lite_holiday_transfer_busy());
    limit=100;while(!finished && limit--) pump();
    assert(limit && lite_nvm_take(5,&success,&revision,&checksum));
    /* A completion deferred behind HVX must be dropped on reconnect too. */
    make_blob(6,true);begin(17);assert(data(17,0,20)==7);request(4,17);send(5);
    assert(!lite_holiday_transfer_process(now));
    request(0,18);send(5);lite_holiday_transfer_process(now);
    limit=100;while(owner && limit--) { pump();lite_holiday_transfer_process(now); }
    assert(limit && !owner);
    lite_holiday_disconnected();++generation;lite_holiday_transfer_process(now);
    assert(!reply());request(4,17);send(5);lite_holiday_transfer_process(now);
    assert(reply()==5 && response[4]==RS_INVALID);
    /* CCCD off cancels within the SAME connection generation. An accepted
     * COMMIT remains durable, with no undeliverable ACK holding idle busy. */
    make_blob(7,true);begin(19);assert(data(19,0,20)==7);request(4,19);send(5);
    assert(!lite_holiday_transfer_process(now) && owner);
    lite_holiday_disconnected();lite_holiday_transfer_process(now);
    limit=100;updated=false;
    while(owner && limit--) { pump();updated|=lite_holiday_transfer_process(now); }
    assert(limit && updated && !reply() && !lite_holiday_transfer_busy());
    assert(calendar_resource_holiday(2027,1,7,&work) && work);
    request(0,20);send(5);lite_holiday_transfer_process(now);
    assert(reply()==20 && response[3]==20 && response[4]==RS_OK);
    puts("PASS: holiday framing/CRC/retries, leased staging, durable ACK, failures, compaction, MTU20, disconnect/CCCD");
}
