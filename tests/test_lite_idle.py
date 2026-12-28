"""Run production idle/disconnect decisions with delayed SDK completion."""
import os
from pathlib import Path
import re
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
source = (root / 'EPD/service/EPD_service.c').read_text(encoding='utf-8')


def function(name):
    match = re.search(r'(?:static )?(?:bool|void) ' + name + r'\([^;]+?\{', source)
    assert match, name
    end, depth = match.end(), 1
    while depth:
        depth += (source[end] == '{') - (source[end] == '}')
        end += 1
    return source[match.start():end]


fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "epd_offline.h"
#include "epd_ext_protocol.h"
#include "epd_protocol.h"
#include "epd_features.h"
#include "EPD_config.h"
#define BLE_CONN_HANDLE_INVALID UINT16_MAX
#define BLE_GATT_ATT_MTU_DEFAULT 23U
#define NRF_SUCCESS 0U
#define NRF_ERROR_INVALID_STATE 8U
#define BLE_HCI_REMOTE_USER_TERMINATED_CONNECTION 0x13U
#define CRITICAL_REGION_ENTER() ++critical
#define CRITICAL_REGION_EXIT() --critical
typedef struct {
    uint16_t conn_handle, max_data_len;
    uint32_t connection_last_activity;
    bool idle_disconnect_requested, disconnect_pending, connection_was_busy, connect_blink_pending;
    epd_offline_t offline;
    bool is_refreshing, init_pending, init_running, init_ack_pending;
    bool mode_ack_pending, picture_entry_pending, is_notification_enabled;
    uint8_t probe_token, probe_with_id, initial_notify, time_status_token, config_read_token;
    uint32_t connection_generation;
    struct { uint16_t cccd_handle, value_handle; } char_handles;
    bool bulk_reply_pending, record_ack_pending, config_read_pending;
    bool time_status_pending, annotations_incompatible_pending;
    bool time_status_subscribed;
    uint16_t time_status_generation;
    struct { bool count, is_processing, is_scheduled; } cmd_queue;
    struct { bool pending, processing, scheduled; } display_queue;
    struct { bool transfer_active; } transfer_ctx;
    struct { bool active; } annotations_tx;
} ble_epd_t;
typedef struct { uint16_t handle, len; uint8_t data[16]; } ble_gatts_evt_write_t;
typedef struct { struct {
    struct { uint16_t conn_handle; } gap_evt;
    struct { struct { ble_gatts_evt_write_t write; } params; } gatts_evt;
} evt; } ble_evt_t;
static uint32_t now, sdk_result;
static unsigned disconnects, critical;
static bool config_busy, annotation_busy, broadcast_busy, holiday_busy, nvm_busy;
static uint16_t time_generation;
static uint16_t idle_timeout = EPD_IDLE_TIMEOUT_DEFAULT_S;
static uint16_t lite_idle_timeout_seconds(void) { return idle_timeout; }
static unsigned broadcast_requests, holiday_requests, broadcast_cancels, holiday_cancels;
#define EPD_CMD_GET_CONFIG 0x93U
#define EPD_CMD_RESOURCE 0x26U
#define EPD_CMD_WRITE_BLOCK 0x08U
#define RS_BUSY 1U
#define NRF_LOG_DEBUG(...) ((void)0)
#define NRF_LOG_INFO(...) ((void)0)
#define ble_log(...) ((void)0)
static bool app_shutdown_pending(void) { return false; }
static bool ble_srv_is_notification_enabled(uint8_t *data) { return (data[0] & 1U) != 0U; }
static void lite_broadcast_disconnect(void) { broadcast_busy=false; ++broadcast_cancels; }
static void lite_holiday_disconnected(void) { holiday_busy=false; ++holiday_cancels; }
static void lite_broadcast_request(uint8_t *p, unsigned n, unsigned generation) {
    (void)p; (void)n; (void)generation; ++broadcast_requests; broadcast_busy=true;
}
static void lite_holiday_receive(uint8_t *p, unsigned n, unsigned generation) {
    (void)p; (void)n; (void)generation; ++holiday_requests; holiday_busy=true;
}
static void resource_transfer_receive(uint8_t *p, unsigned n, unsigned generation) {
    (void)p; (void)n; (void)generation; assert(!"unexpected resource request");
}
static bool resource_session;
static bool resource_protocol_entered(void) { return resource_session; }
#if !EPD_IS_LITE
static bool resource_pending;
static bool resource_transfer_busy(void) { return resource_pending; }
epd_ble_settings_t epd_config_ble_settings(void) {
    return (epd_ble_settings_t){EPD_FULL_ADV_INTERVAL, idle_timeout};
}
#endif
static bool resource_transfer_running(void) { return false; }
static bool is_bulk_data_command(uint8_t cmd) { (void)cmd; return false; }
static bool is_urgent_command(uint8_t cmd) { (void)cmd; return false; }
static bool epd_cmd_is_immediate(uint8_t cmd) { (void)cmd; return false; }
#define epd_cmd_queue_push(...) false
static void epd_command_ack(ble_epd_t *p, const uint8_t *data, unsigned len, unsigned result) {
    (void)p; (void)data; (void)len; (void)result; assert(!"unexpected command ACK");
}
static void epd_execute_command(ble_epd_t *p, uint8_t *data, unsigned len) {
    (void)p; (void)data; (void)len; assert(!"unexpected immediate command");
}
static void epd_service_schedule_cmd(ble_epd_t *p) { (void)p; }
static uint32_t app_uptime_seconds(void) { return now; }
bool epd_config_busy(void) { return config_busy; }
static bool calendar_annotations_store_maintenance_ready(void) { return !annotation_busy; }
static bool lite_broadcast_busy(void) { return broadcast_busy; }
static bool lite_holiday_transfer_busy(void) { return holiday_busy; }
static bool lite_nvm_busy(void) { return nvm_busy; }
static uint16_t lite_time_generation(void) { return time_generation; }
static uint32_t sd_ble_gap_disconnect(uint16_t handle, uint8_t reason) {
    assert(critical == 1 && handle == 7 && reason == 0x13);
    ++disconnects;
    return sdk_result;
}
/* PRODUCTION */
static ble_epd_t connect_at(uint32_t uptime) {
    ble_epd_t p = {0};
    ble_evt_t event = {.evt.gap_evt.conn_handle=7};
    now=uptime; sdk_result=0; disconnects=0;
    on_connect(&p, &event);
    assert(p.connection_last_activity==now && !p.idle_disconnect_requested);
    return p;
}
int main(void) {
    ble_epd_t p = connect_at(100);
    now=219; ble_epd_idle_process(&p); assert(!disconnects);
    now=220; ble_epd_idle_process(&p);
    assert(disconnects==1 && p.idle_disconnect_requested && p.conn_handle==7);
    /* Request success is not the disconnect event: no early state cleanup. */
    now=1000; ble_epd_idle_process(&p); assert(disconnects==1);
    p=connect_at(100); idle_timeout=45;
    now=144; ble_epd_idle_process(&p); assert(!disconnects);
    now=145; ble_epd_idle_process(&p); assert(disconnects==1);
    p=connect_at(100); idle_timeout=0;
    now=100000; ble_epd_idle_process(&p); assert(!disconnects);
    broadcast_busy=true; ble_epd_idle_process(&p); assert(p.connection_was_busy);
    idle_timeout=10; broadcast_busy=false;
    now=100020; ble_epd_idle_process(&p); assert(!disconnects);
    now=100029; ble_epd_idle_process(&p); assert(!disconnects);
    now=100030; ble_epd_idle_process(&p); assert(disconnects==1);
    idle_timeout=EPD_IDLE_TIMEOUT_DEFAULT_S;
    p=connect_at(UINT32_MAX-60U);
    now=58; ble_epd_idle_process(&p); assert(!disconnects);
    now=59; ble_epd_idle_process(&p); assert(disconnects==1);
    /* Every pending operation gets a complete idle interval after it drains. */
    size_t guards[] = {
        offsetof(ble_epd_t,is_refreshing), offsetof(ble_epd_t,init_pending),
        offsetof(ble_epd_t,init_running), offsetof(ble_epd_t,init_ack_pending),
        offsetof(ble_epd_t,mode_ack_pending), offsetof(ble_epd_t,initial_notify),
        offsetof(ble_epd_t,picture_entry_pending), offsetof(ble_epd_t,bulk_reply_pending),
        offsetof(ble_epd_t,record_ack_pending), offsetof(ble_epd_t,config_read_pending),
        offsetof(ble_epd_t,time_status_pending), offsetof(ble_epd_t,annotations_incompatible_pending),
        offsetof(ble_epd_t,cmd_queue.count), offsetof(ble_epd_t,cmd_queue.is_processing),
        offsetof(ble_epd_t,cmd_queue.is_scheduled), offsetof(ble_epd_t,display_queue.pending),
        offsetof(ble_epd_t,display_queue.processing), offsetof(ble_epd_t,display_queue.scheduled),
        offsetof(ble_epd_t,transfer_ctx.transfer_active), offsetof(ble_epd_t,annotations_tx.active)
    };
    for (unsigned i=0;i<sizeof(guards)/sizeof(*guards);++i) {
        p=connect_at(0);
        bool *flag=(bool *)((uint8_t *)&p+guards[i]); *flag=true;
        now=500; ble_epd_idle_process(&p); assert(!disconnects);
        *flag=false; now=501; ble_epd_idle_process(&p); assert(!disconnects);
        now=620; ble_epd_idle_process(&p); assert(!disconnects);
        now=621; ble_epd_idle_process(&p); assert(disconnects==1);
    }
    bool *owners[]={&config_busy,&annotation_busy,&broadcast_busy,&holiday_busy,&nvm_busy};
    for (unsigned i=0;i<sizeof(owners)/sizeof(*owners);++i) {
        p=connect_at(0); *owners[i]=true;
        now=500; ble_epd_idle_process(&p); assert(!disconnects);
        *owners[i]=false; now=501; ble_epd_idle_process(&p); assert(!disconnects);
        now=620; ble_epd_idle_process(&p); assert(!disconnects);
        now=621; ble_epd_idle_process(&p); assert(disconnects==1);
    }
    p=connect_at(0); epd_offline_queued(&p.offline,false);
    now=500; ble_epd_idle_process(&p); assert(!disconnects);
    epd_offline_completed(&p.offline,1);
    now=501; ble_epd_idle_process(&p); assert(!disconnects);
    now=620; ble_epd_idle_process(&p); assert(!disconnects);
    now=621; ble_epd_idle_process(&p); assert(disconnects==1);
    p=connect_at(0); p.time_status_subscribed=true; time_generation=1;
    now=500; ble_epd_idle_process(&p); assert(!disconnects);
    p.time_status_generation=1; now=501; ble_epd_idle_process(&p); assert(!disconnects);
    now=621; ble_epd_idle_process(&p); assert(disconnects==1);
    time_generation=0;
    /* The real connect event clears old request/busy flags on a reused service. */
    p.connection_was_busy=true;
    ble_evt_t event = {.evt.gap_evt.conn_handle=7};
    now=700; on_connect(&p,&event);
    assert(!p.idle_disconnect_requested && !p.connection_was_busy && p.connection_last_activity==700);
    /* A request near the deadline extends the connection; RTC date irrelevant. */
    p=connect_at(0); now=119; p.connection_last_activity=now;
    now=120; ble_epd_idle_process(&p); assert(!disconnects);
    now=239; ble_epd_idle_process(&p); assert(disconnects==1);
    /* Transient/permanent API failure is bounded, not a hot loop or reset. */
    p=connect_at(0); sdk_result=17;
    now=120; ble_epd_idle_process(&p); assert(disconnects==1 && !p.idle_disconnect_requested);
    for(unsigned i=0;i<1000;++i) ble_epd_idle_process(&p);
    assert(disconnects==1);
    now=240; ble_epd_idle_process(&p); assert(disconnects==2);
    p=connect_at(0); sdk_result=NRF_ERROR_INVALID_STATE;
    now=120; ble_epd_idle_process(&p); assert(disconnects==1 && p.idle_disconnect_requested);
    p=connect_at(0); p.conn_handle=BLE_CONN_HANDLE_INVALID;
    now=500; ble_epd_idle_process(&p); assert(!disconnects);
    p=connect_at(0); p.disconnect_pending=true;
    now=500; ble_epd_idle_process(&p); assert(!disconnects);
    p=connect_at(0); p.offline.state=EPD_OFFLINE_ACK;
    now=500; ble_epd_idle_process(&p); assert(!disconnects);
    /* Execute the real BLE gateway and CCCD handler: lost recipients may not
     * own a pending EXT response forever, but accepted Flash still drains. */
    p=connect_at(0); p.char_handles.cccd_handle=2; p.char_handles.value_handle=3;
    uint8_t ext[]={EPD_CMD_EXT,EPD_EXT_OP_GET,EPD_EXT_RECORD_BROADCAST,1,7};
    epd_service_on_write(&p,ext,sizeof(ext));
    ext[2]=EPD_EXT_RECORD_HOLIDAY; epd_service_on_write(&p,ext,sizeof(ext));
    ext[2]=EPD_EXT_RECORD_TIME_STATUS; epd_service_on_write(&p,ext,sizeof(ext));
    assert(!broadcast_requests && !holiday_requests && !p.time_status_pending);
    ble_evt_t write={.evt.gatts_evt.params.write={.handle=2,.len=2,.data={1,0}}};
    on_write(&p,&write); assert(p.is_notification_enabled && p.initial_notify==(EPD_NOTIFY_CONNECTED | EPD_NOTIFY_UPTIME | EPD_NOTIFY_TIME));
    uint8_t query[]={EPD_CMD_CLOCK_PROBE,17,1};
    epd_service_on_write(&p,query,1);
    assert(!(p.initial_notify & EPD_NOTIFY_PROBE));
    epd_service_on_write(&p,query,2);
    assert(p.probe_token==17 && (p.initial_notify & EPD_NOTIFY_PROBE));
    assert(!p.probe_with_id);
    p.initial_notify &= ~EPD_NOTIFY_PROBE;
    epd_service_on_write(&p,query,3);
    assert(p.probe_with_id && (p.initial_notify & EPD_NOTIFY_PROBE));
    ext[2]=EPD_EXT_RECORD_IDLE_TIMEOUT; epd_service_on_write(&p,ext,sizeof(ext));
    ext[2]=EPD_EXT_RECORD_HOLIDAY; epd_service_on_write(&p,ext,sizeof(ext));
    assert(broadcast_requests==1 && holiday_requests==1 && broadcast_busy && holiday_busy);
    nvm_busy=true; now=20; write.evt.gatts_evt.params.write.data[0]=0;
    p.init_ack_pending=true; p.initial_notify|=EPD_NOTIFY_INIT;
    on_write(&p,&write);
    assert(!p.is_notification_enabled && !p.initial_notify && !p.init_ack_pending);
    assert(broadcast_cancels==1 && holiday_cancels==1 && !broadcast_busy && !holiday_busy);
    assert(nvm_busy); now=500; ble_epd_idle_process(&p); assert(!disconnects);
    nvm_busy=false; now=501; ble_epd_idle_process(&p); assert(!disconnects);
    now=621; ble_epd_idle_process(&p); assert(disconnects==1);
    /* Re-enabling notifications keeps EXT usable without a reconnect. */
    p=connect_at(700); p.char_handles.cccd_handle=2;
    write.evt.gatts_evt.params.write.data[0]=1; on_write(&p,&write);
    ext[2]=EPD_EXT_RECORD_TIME_STATUS; epd_service_on_write(&p,ext,sizeof(ext));
    assert(p.time_status_pending && p.time_status_token==7 && p.time_status_subscribed);
    assert(!critical);
    puts("PASS: lite idle deadline, pending work, TX drain, reconnect, rollover, SDK errors");
}
'''
production = '\n'.join(function(name) for name in (
    'epd_lite_control_cancel', 'on_connect', 'epd_resource_idle', 'ble_epd_idle_process',
    'epd_command_blocked', 'epd_service_on_write', 'on_write'))
main = (root / 'main.c').read_text(encoding='utf-8')
assert re.search(r'if \(!m_dfu_pending && !m_lite_shutdown_pending\)\s+ble_epd_idle_process', main)
write = source.split('static void epd_service_on_write(', 1)[1]
assert write.index('connection_last_activity = app_uptime_seconds()') < write.index('EPD_CMD_EXT')
cccd = function('on_write')
assert 'connection_last_activity = app_uptime_seconds()' in cccd
out = root / os.environ.get('HOST_TEST_OUT', '_build/host_tests')
out.mkdir(parents=True, exist_ok=True)
generated = out / 'lite_idle_generated.c'
generated.write_text(fixture.replace('/* PRODUCTION */', production), encoding='utf-8')
binary = out / 'test_lite_idle.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
    '-std=c11', '-Wall', '-Werror', '-DEPD_PROFILE_LITE=1', '-IEPD/app', '-IEPD/service', '-IEPD/board',
    str(generated), '-o', str(binary)], cwd=root, check=True)
subprocess.run([str(binary)], check=True)

full_checks = r'''
int main(void) {
    ble_epd_t p = connect_at(100);
    assert(p.connect_blink_pending);
    p.char_handles.cccd_handle = 2;
    ble_evt_t write = {.evt.gatts_evt.params.write={.handle=2,.len=2,.data={1,0}}};
    on_write(&p, &write);
    assert(p.is_notification_enabled && !p.init_pending);
    assert(p.initial_notify == (EPD_NOTIFY_CONNECTED | EPD_NOTIFY_UPTIME | EPD_NOTIFY_TIME));
    p.initial_notify = 0;
    idle_timeout = 0;
    now = 10000; ble_epd_idle_process(&p); assert(!disconnects);
    idle_timeout = 120;

    p = connect_at(0);
    now = 121; ble_epd_idle_process(&p); assert(!disconnects);
    p.is_notification_enabled = true;
    p.connection_last_activity = now;

    /* The periodic clock update delays the decision, but keeps the deadline. */
    now = 180; p.display_queue.pending = true; ble_epd_idle_process(&p);
    now = 181; p.display_queue.pending = false; ble_epd_idle_process(&p);
    now = 241; p.display_queue.pending = true; ble_epd_idle_process(&p);
    assert(!disconnects);
    now = 242; p.display_queue.pending = false; ble_epd_idle_process(&p);
    assert(disconnects == 1);

    /* Wait for pending RX and the last ACK, then start a complete interval. */
    p = connect_at(0); p.is_notification_enabled = true;
    now = 130; resource_pending = true; ble_epd_idle_process(&p);
    now = 131; resource_pending = false; p.offline.notifications = 1;
    ble_epd_idle_process(&p); assert(!disconnects);
    now = 250; p.offline.notifications = 0; ble_epd_idle_process(&p);
    now = 369; ble_epd_idle_process(&p); assert(!disconnects);
    now = 370; ble_epd_idle_process(&p); assert(disconnects == 1);
    puts("PASS: Full default, service discovery, clock refresh, resource work and ACK drain");
}
'''
generated = out / 'full_idle_generated.c'
generated.write_text(
    fixture.split('int main(void) {', 1)[0].replace('/* PRODUCTION */', production) + full_checks,
    encoding='utf-8',
)
binary = out / 'test_full_idle.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
    '-std=c11', '-Wall', '-Werror', '-Wno-unused-function', '-IEPD/app', '-IEPD/service', '-IEPD/board',
    str(generated), '-o', str(binary)], cwd=root, check=True)
subprocess.run([str(binary)], check=True)
