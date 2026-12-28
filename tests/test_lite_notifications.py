"""Compile the production notification pump with a full/backpressured BLE shim."""
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
out = root / os.environ.get('HOST_TEST_OUT', '_build/lite_notification_tests')
out.mkdir(parents=True, exist_ok=True)
source = (root / 'EPD/service/epd_service_control.c').read_text(encoding='utf-8')
start = source.index('void epd_control_notifications_process(')
start_body = source.index('{', start)
depth = 1
end = start_body + 1
while depth:
    depth += (source[end] == '{') - (source[end] == '}')
    end += 1
fixture = r'''
#include <stdint.h>
#include <stdbool.h>
#include <string.h>
#include <assert.h>
#include <stdio.h>
#include "epd_protocol.h"
#define EPD_IS_LITE 1
#define EPD_TIME_STATUS_LEN 20
#define NRF_SUCCESS 0
#define BLE_CONN_HANDLE_INVALID 65535
#define CRITICAL_REGION_ENTER()
#define CRITICAL_REGION_EXIT()
typedef struct { uint8_t display_mode, bytes[13]; } epd_config_t;
typedef struct {
    epd_config_t config;
    uint8_t mode_ack[8], probe_token, probe_with_id, initial_notify, time_status_token;
    uint32_t connection_generation;
    uint16_t conn_handle, max_data_len, time_status_generation;
    bool time_status_subscribed;
    bool init_ack_pending, mode_ack_pending, is_notification_enabled, disconnect_pending, time_status_pending;
    bool force_full_refresh;
} ble_epd_t;
#define MODE_CALENDAR 1
#define MODE_TODO 5
#define EPD_EXT_RECORD_TODO 5
static uint32_t app_uptime_seconds(void) { return 0; }
static void app_clock_probe(uint8_t *p, uint8_t with_id) { memset(p, 1, with_id ? 18 : 10); }
static uint32_t app_uptime_128hz(void) { return 12345U; }
static uint32_t timestamp(void) { return UINT32_MAX; }
static void ble_epd_on_timer(ble_epd_t *p, uint32_t t, bool force) { (void)p;(void)t;(void)force; }
static uint8_t lite_holiday_transfer_process(uint32_t now, uint16_t mtu) { (void)now;(void)mtu;return 0; }
static const uint8_t *lite_holiday_reply(uint16_t *n, uint32_t *g) { *n=0;*g=0;return NULL; }
static void lite_holiday_reply_sent(void) {}
static bool blocked;
static void lite_broadcast_process(const epd_config_t *p) { (void)p; }
static const uint8_t *lite_broadcast_response(uint16_t *n, uint32_t *g) {
    *n=0;*g=0;return NULL;
}
static void lite_broadcast_response_sent(void) {}
static unsigned count;
static uint8_t lengths[10], first[10];
static int resource_notification_send(ble_epd_t *p, uint32_t gen, uint8_t *data, uint16_t len) {
    assert(gen == p->connection_generation);
    if (blocked) return 1;
    if (data[0] == EPD_RSP_CLOCK_PROBE)
        assert(len == (p->probe_with_id ? 20 : 12) && data[1] == 17 && data[2] == 1 && data[len-1] == 1);
    lengths[count]=len;first[count++]=data[0];return 0;
}
static uint16_t EPD_ReadVoltageAndCache(void) { return 3000; }
static unsigned epd_make_mtu_string(char *p, unsigned mtu) {
    (void)mtu;memcpy(p,"mtu=23",6);return 6;
}
static unsigned epd_make_prefixed_uint(char *p, const char *prefix, unsigned v) {
    assert((!strcmp(prefix, "u=") && v == 12345U) ||
           (!strcmp(prefix, "t=") && v == UINT32_MAX) ||
           (!strcmp(prefix, "v=") && v == 3000U));
    memcpy(p,prefix,2);return 2;
}
static uint16_t time_generation = 1;
static uint16_t lite_time_generation(void) { return time_generation; }
static void lite_time_status(uint8_t *p, uint8_t token) {
    memset(p,0,20);p[0]=0xac;p[12]=token;p[10]=(uint8_t)time_generation;
}
/* PRODUCTION */
int main(void) {
    ble_epd_t p={0};p.is_notification_enabled=true;p.initial_notify=EPD_NOTIFY_CONNECTED;
    p.time_status_pending=true;p.time_status_token=7;p.time_status_subscribed=true;
    blocked=true;epd_control_notifications_process(&p);
    assert(p.initial_notify==EPD_NOTIFY_CONNECTED && p.time_status_pending && count==0);
    blocked=false;
    epd_control_notifications_process(&p);
    epd_control_notifications_process(&p);
    epd_control_notifications_process(&p);
    assert(count==4 && lengths[0]==14 && first[1]=='m' && first[2]=='v');
    assert(first[3]==0xac && lengths[3]==20 && !p.time_status_pending);
    epd_control_notifications_process(&p);assert(count==4);
    ++time_generation;
    epd_control_notifications_process(&p);assert(count==5 && p.time_status_generation==2);
    epd_control_notifications_process(&p);assert(count==5);
    p.time_status_pending=true;blocked=true;
    epd_control_notifications_process(&p);assert(p.time_status_pending);
    p.disconnect_pending=true;epd_control_notifications_process(&p);
    assert(!p.time_status_pending && !p.time_status_subscribed && count==5);
    ble_epd_t q = {0};
    q.is_notification_enabled = true;
    q.initial_notify = EPD_NOTIFY_UPTIME | EPD_NOTIFY_TIME | EPD_NOTIFY_VOLTAGE;
    blocked = true;
    epd_control_notifications_process(&q);
    assert(count == 5 && q.initial_notify == (EPD_NOTIFY_UPTIME | EPD_NOTIFY_TIME | EPD_NOTIFY_VOLTAGE));
    blocked = false;
    epd_control_notifications_process(&q);
    assert(count == 6 && first[5] == 'u');
    epd_control_notifications_process(&q);
    assert(count == 7 && first[6] == 't' && q.initial_notify == EPD_NOTIFY_VOLTAGE);
    epd_control_notifications_process(&q);
    assert(count == 8 && first[7] == 'v' && !q.initial_notify);
    q.probe_token = 17;
    q.initial_notify = EPD_NOTIFY_PROBE;
    blocked = true;
    epd_control_notifications_process(&q);
    assert(count == 8 && q.initial_notify == EPD_NOTIFY_PROBE);
    blocked = false;
    epd_control_notifications_process(&q);
    assert(count == 9 && first[8] == EPD_RSP_CLOCK_PROBE && !q.initial_notify);
    q.probe_with_id = 1;
    q.initial_notify = EPD_NOTIFY_PROBE;
    epd_control_notifications_process(&q);
    assert(count == 10 && lengths[9] == 20 && !q.initial_notify);
    puts("PASS: initial order, time GET/push, HVX retry, disconnect cancellation");
}
'''
generated = out / 'notifications.c'
generated.write_text(fixture.replace('/* PRODUCTION */', source[start:end]), encoding='utf-8')
binary = out / 'notifications.exe'
cc = os.environ.get('HOST_CC', 'gcc')
subprocess.run([cc, '-std=c11', '-Wall', '-Werror', '-I' + str(root / 'EPD/service'),
                str(generated), '-o', str(binary)], check=True)
subprocess.run([str(binary)], check=True)
