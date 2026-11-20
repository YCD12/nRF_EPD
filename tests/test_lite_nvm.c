/* Production NVM adapter + store. Only SDK calls, observer registration and
 * the memory-mapped Flash read view are substituted on the host. */
#include "lite_store.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
static uint32_t memory[2048];
static uint32_t uptime;
uint32_t app_uptime_seconds(void) { return uptime; }
static void mapped_store_init(const lite_store_io_t *io) {
    assert((uintptr_t)io->memory==0x27000UL);
    lite_store_io_t mapped=*io;
    mapped.memory=(const uint8_t *)memory;
    lite_store_init(&mapped);
}
#define lite_store_init mapped_store_init
#include "../EPD/storage/lite_nvm.c"
#undef lite_store_init

static const uint32_t *inflight;
static uint32_t saved[192], off, words;
static bool pending, erasing;
static unsigned busy_budget, error_budget, attempts, erases[2];
static uint32_t accept(void) {
    assert(!pending); ++attempts;
    if(busy_budget) { --busy_budget; return NRF_ERROR_BUSY; }
    if(error_budget) { --error_budget; return NRF_ERROR_INTERNAL; }
    pending=true; return NRF_SUCCESS;
}
uint32_t sd_flash_write(uint32_t *dst,const uint32_t *src,uint32_t n) {
    uintptr_t address=(uintptr_t)dst;
    assert(address>=BASE && address+n*4<=BASE+8192 && !(address%4));
    assert(!((uintptr_t)src%4) && n<=192 && n);
    uint32_t r=accept();
    if(r==NRF_SUCCESS) {
        off=(uint32_t)(address-BASE);words=n;inflight=src;erasing=false;
        memcpy(saved,src,n*4);
    }
    return r;
}
uint32_t sd_flash_page_erase(uint32_t page) {
    assert(page>=BASE/4096 && page<BASE/4096+2);
    uint32_t r=accept();
    if(r==NRF_SUCCESS) { off=(page-BASE/4096)*4096;erasing=true; }
    return r;
}
static void event(uint32_t id) {
    assert(lite_flash_observer.priority==0 && !lite_flash_observer.context);
    lite_flash_observer.handler(id,lite_flash_observer.context);
}
static void complete(bool ok) {
    assert(pending);
    if(erasing) {
        if(ok) { memset((uint8_t *)memory+off,0xFF,4096);++erases[off/4096]; }
    } else {
        assert(!memcmp(inflight,saved,words*4)); /* immutable until SOC event */
        if(ok) for(unsigned i=0;i<words;i++) {
            assert((memory[off/4+i]&saved[i])==saved[i]);
            memory[off/4+i]&=saved[i];
        }
    }
    pending=false;
    event(ok?NRF_EVT_FLASH_OPERATION_SUCCESS:NRF_EVT_FLASH_OPERATION_ERROR);
}
static void delay_and_complete(bool ok) {
    unsigned before=attempts;
    for(unsigned i=0;i<20;i++) {
        event(0xDEAD);lite_nvm_process();
        assert(pending && attempts==before && lite_nvm_busy());
        assert(!lite_nvm_take(1,NULL,NULL,NULL));
        assert(!lite_nvm_submit(2,"",0));
        if(!erasing) assert(!memcmp(inflight,saved,words*4));
    }
    complete(ok);
}
static bool finish(uint8_t type) {
    bool ok=false;
    unsigned limit=100;
    do {
        lite_nvm_process();
        if(pending) delay_and_complete(true);
        if(lite_nvm_take(type,&ok,NULL,NULL)) return ok;
    } while(--limit);
    assert(0);return false;
}
static uint32_t value(uint8_t type) {
    uint32_t v=0;uint16_t n=0;
    assert(lite_store_read(type,&v,4,&n,NULL,NULL) && n==4);return v;
}
int main(void) {
    memset(memory,0xFF,sizeof(memory));lite_nvm_init();
    assert(write_io(1,saved,1)==2 && write_io(8192,saved,1)==2);
    assert(write_io(8188,saved,2)==2 && erase_io(2)==2 && !attempts);
    event(NRF_EVT_FLASH_OPERATION_SUCCESS); /* unrelated operation while idle */
    uint32_t a=41;
    assert(lite_nvm_submit(1,&a,4));a=99;
    busy_budget=2;
    lite_nvm_process();assert(!pending && !lite_nvm_take(1,NULL,NULL,NULL));
    lite_nvm_process();assert(!pending);
    assert(finish(1) && value(1)==41);

    /* Keep ownership through completion until the right consumer takes it. */
    assert(lite_nvm_submit(2,&a,4));
    while(lite_store_busy()) {
        lite_nvm_process(); if(pending) complete(true);
    }
    assert(lite_nvm_busy()); /* completed SDK operation, result not consumed */
    assert(!lite_nvm_submit(3,&a,4) && !lite_nvm_take(1,NULL,NULL,NULL));
    bool ok=false;uint32_t rev=0,crc=0;
    assert(lite_nvm_take(2,&ok,&rev,&crc) && ok && rev==1 && crc);
    assert(!lite_nvm_take(2,NULL,NULL,NULL));
    assert(!lite_nvm_busy());

    a=123;assert(lite_nvm_submit(1,&a,4));error_budget=1;
    assert(!finish(1) && value(1)==41); /* immediate SDK error */
    a=124;assert(lite_nvm_submit(1,&a,4));lite_nvm_process();assert(pending);
    delay_and_complete(false); /* asynchronous SOC error */
    assert(!finish(1) && value(1)==41);
    assert(lite_nvm_submit(1,&a,4) && finish(1) && value(1)==124);
    lite_nvm_init();assert(value(1)==124 && value(2)==99);

    /* Persistent SDK BUSY has never accepted an operation. It must finish
     * with IO failure after 10 s rather than block config/anchor shutdown. */
    uptime=UINT32_MAX-5U;busy_budget=100;
    assert(lite_nvm_submit(1,&a,4));
    lite_nvm_process();assert(!pending);
    uptime=3U;lite_nvm_process();assert(!lite_nvm_take(1,NULL,NULL,NULL));
    uptime=4U;lite_nvm_process();
    assert(lite_nvm_take(1,&ok,NULL,NULL) && !ok && value(1)==124);
    busy_budget=0;
    assert(lite_nvm_submit(1,&a,4));lite_nvm_process();assert(pending);
    unsigned started=attempts;uptime+=100U;
    lite_nvm_process();
    assert(pending && attempts==started && !lite_nvm_take(1,NULL,NULL,NULL));
    complete(true);assert(finish(1)); /* accepted I/O never timed out */

    /* Maximum live snapshot plus many rollovers. Exercise real erase/write
     * adapter addresses and source-buffer lifetime during compaction copies. */
    static const unsigned lengths[]={14,5,9,748,8};
    uint8_t bytes[748];
    for(unsigned type=1;type<=5;type++) {
        memset(bytes,type,lengths[type-1]);
        assert(lite_nvm_submit(type,bytes,lengths[type-1]) && finish(type));
    }
    unsigned initial=erases[0]+erases[1];
    for(unsigned i=0;i<1000;i++) {
        memset(bytes,(uint8_t)i,9);
        assert(lite_nvm_submit(3,bytes,9) && finish(3));
    }
    lite_nvm_init();
    for(unsigned type=1;type<=5;type++) {
        uint16_t n=0;
        assert(lite_store_read(type,bytes,sizeof(bytes),&n,NULL,NULL));
        assert(n==lengths[type-1]);
        for(unsigned i=0;i<n;i++) assert(bytes[i]==(type==3?(uint8_t)999:type));
    }
    assert(erases[0]+erases[1]>initial &&
           (erases[0]>erases[1]?erases[0]-erases[1]:erases[1]-erases[0])<=1);
    printf("PASS: production NVM observer/SDK adapter BUSY/errors/delays/owner/compaction (%u/%u erases)\n",
           erases[0],erases[1]);
}
