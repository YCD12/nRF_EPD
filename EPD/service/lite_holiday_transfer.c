#include "lite_holiday_transfer.h"
#include "lite_holiday.h"
#include "resource_store.h"
#include "app_util_platform.h"
#include <string.h>

/* BLE observer only copies frames; all CRC, NVM and parsing run in main.
 * Stop-and-wait plus a separate BUSY reply preserves the accepted frame. */
static uint8_t frame[244], reply[20], busy_reply[5];
static volatile uint16_t frame_length;
static volatile uint16_t reply_length;
static volatile bool cancel_pending, processing, busy_pending;
static uint32_t frame_generation, reply_generation, busy_generation, epoch;
static uint32_t commit_epoch, commit_generation;
static bool awaiting_commit;
/* One accepted commit can finish while an earlier BUSY reply is blocked.
 * Drain NVM immediately, retaining its ACK separately until HVX is available. */
static uint8_t commit_reply[13], commit_reply_length;
void lite_holiday_receive(const uint8_t *data,uint16_t n,uint32_t generation) {
    if(n<5 || n>sizeof(frame)) return;
    if(frame_length || processing || reply_length || cancel_pending) {
        if(!busy_pending) {
            busy_reply[0]=0xAD; busy_reply[1]=data[1]; busy_reply[2]=3;
            busy_reply[3]=data[4]; busy_reply[4]=RS_BUSY;
            busy_generation=generation; busy_pending=true;
        }
        return;
    }
    memcpy(frame,data,n); frame_generation=generation; frame_length=n;
}
void lite_holiday_disconnected(void) {
    ++epoch; cancel_pending=true; frame_length=reply_length=0; busy_pending=false;
}
bool lite_holiday_transfer_process(uint32_t now) {
    uint8_t response[20]; uint16_t length=0;
    uint32_t start_epoch;
    bool cancel,changed=false;
    CRITICAL_REGION_ENTER();
    start_epoch=epoch; cancel=cancel_pending; cancel_pending=false;
    CRITICAL_REGION_EXIT();
    if(cancel) { lite_holiday_cancel(); commit_reply_length=0; }
    /* Timeout/lease release and NVM completion never depend on notifications. */
    uint8_t result=lite_holiday_process(now,response,&changed);
    if(result && awaiting_commit) {
        awaiting_commit=false;
        if(commit_epoch!=start_epoch) { result=0; lite_holiday_cancel(); }
        else if(!cancel) {
            memcpy(commit_reply,response,result); commit_reply_length=result;
        }
    }
    if(cancel && result) lite_holiday_cancel();
    if(reply_length) return changed;
    result=0;
    if(commit_reply_length) {
        memcpy(response,commit_reply,commit_reply_length); result=commit_reply_length;
        commit_reply_length=0; reply_generation=commit_generation;
    }
    if(!result && !cancel) {
        CRITICAL_REGION_ENTER();
        if(frame_length && !reply_length) {
            length=frame_length; processing=true;
            reply_generation=frame_generation;
        }
        CRITICAL_REGION_EXIT();
        if(length) {
            result=lite_holiday_command(frame,length,now,response);
            if(!result) {
                awaiting_commit=true; commit_epoch=start_epoch; commit_generation=reply_generation;
            }
        }
    }
    CRITICAL_REGION_ENTER();
    if(epoch==start_epoch) {
        if(result && !cancel) { memcpy(reply,response,result); reply_length=result; }
        if(length) frame_length=0;
    }
    processing=false;
    CRITICAL_REGION_EXIT();
    return changed;
}
const uint8_t *lite_holiday_reply(uint16_t *length,uint32_t *generation) {
    if(reply_length) { *length=reply_length; *generation=reply_generation; return reply; }
    *length=busy_pending?5:0; *generation=busy_generation; return busy_reply;
}
void lite_holiday_reply_sent(void) {
    if(reply_length) reply_length=0; else busy_pending=false;
}
bool lite_holiday_transfer_busy(void) {
    return frame_length || reply_length || busy_pending || cancel_pending ||
           processing || awaiting_commit || commit_reply_length;
}
