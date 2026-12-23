"""Run production time commands and scheduling to avoid reconnect-only redraws."""
import os
from pathlib import Path
import re
import shlex
import subprocess

ROOT=Path(__file__).resolve().parents[1]
source='\n'.join((ROOT/p).read_text(encoding='utf-8') for p in (
    'EPD/service/epd_service_cmd.c','EPD/service/EPD_service.c','main.c'))
def function(name):
    match=re.search(r'(?:static )?(?:bool|void|uint32_t) '+name+r'\([^;]+?\{',source)
    assert match,name
    end,depth=match.end(),1
    while depth:
        depth+=(source[end]=='{')-(source[end]=='}');end+=1
    return source[match.start():end]
production='\n'.join(function(n) for n in ('epd_apply_time_payload',
    'epd_config_apply','epd_update_display_mode','ble_epd_lite_todo_check_ready',
    'epd_lite_todo_process','ble_epd_on_timer','cmd_set_config','cmd_set_time',
    'cmd_sync_time_silent','idle_state_handle'))
boot = source.split('int main(void) {', 1)[1]
boot_display = re.search(r'services_init\(\);\n#if EPD_IS_LITE\n(.*?)\n#endif', boot, re.S)
assert boot_display and boot_display.end() < boot.index('advertising_start();')
production += '\nstatic void load_boot_display(void) {\n' + boot_display[1] + '\n}\n'
display_source=(ROOT/'EPD/service/epd_service_display.c').read_text(encoding='utf-8')
guard_start=display_source.index('    if (p_epd->mode_ack_pending || p_epd->initial_notify ||')
guard_end=display_source.index('    if (!epd_display_queue_begin',guard_start)
production+='\nstatic void try_start_frame(ble_epd_t *p_epd) {\n'+display_source[guard_start:guard_end]+'    ++frames;\n}\n'
fixture=r'''
#include <assert.h>
#include <stdio.h>
#include <stddef.h>
#include <string.h>
#include "EPD_config.h"
#include "epd_cmd_policy.h"
#include "epd_refresh_policy.h"
#include "epd_battery_policy.h"
#define NRF_LOG_INFO(...) ((void)0)
#define NRF_LOG_WARNING(...) ((void)0)
#define EPD_SET_TIME_RATE_LIMIT_S 10U
static uint32_t last_poll;
#define LOW_BATTERY_POLL_INTERVAL_S 10U
#define EPD_ANNOTATIONS_RX_TIMEOUT_S 10U
typedef struct {
    epd_config_t config;
    struct { bool transfer_active; } transfer_ctx;
    struct { bool pending,scheduled; } display_queue;
    bool force_full_refresh,is_refreshing,low_battery_screen_active;
    bool battery_poll_pending,battery_blink_pending,annotations_rx_abort_requested;
    bool mode_ack_pending,init_pending,init_ack_pending,disconnect_pending;
    unsigned initial_notify;
    bool lite_todo_check_pending;
    uint32_t lite_todo_rendered;
    uint32_t last_set_time_ts,last_full_clear,last_refresh_start,annotations_rx_last_activity;
} ble_epd_t;
static uint32_t epoch=1794441600U,uptime=100;
static bool valid=true,retry,retry_wait,store_busy,holiday_busy;
static uint32_t todo_selection,window_start;
static unsigned requests,saves,syncs,frames;
static unsigned retires,loads;
static ble_epd_t m_epd;
static uint32_t m_resetreas, m_timestamp;
static uint32_t lite_time_boot(bool power_on) { return power_on ? 0U : epoch; }
static unsigned sleeps;
static void app_feed_wdt(void) {}
static void nrf_pwr_mgmt_run(void) { ++sleeps; }
#define NRF_LOG_PROCESS() false
static bool epd_config_validate(const epd_config_t *cfg) {
    return epd_display_mode_valid(cfg->display_mode) && cfg->week_start<=6U;
}
static void epd_panel_retire(ble_epd_t *e) { (void)e; ++retires; }
static void EPD_GPIO_Load(epd_config_t *cfg) { (void)cfg; ++loads; }
#define EPD_LED_ReleaseRGB() ((void)0)
static bool resource_protocol_entered(void) { return false; }
static bool resource_transfer_reply_pending(void) { return false; }
static bool epd_resources_ready(void) { return true; }
static bool calendar_annotations_rx_active(void) { return false; }
static bool epd_display_retry_scheduled(void) { return retry; }
static bool epd_display_retry_waiting(void) { return retry && retry_wait; }
static void epd_display_retry_reset(void) { retry=false; }
#define CRITICAL_REGION_ENTER() ((void)0)
#define CRITICAL_REGION_EXIT() ((void)0)
static bool todo_items_ready(void) { return true; }
static bool todo_items_selection_changed(uint32_t ts) { (void)ts;return false; }
static bool lite_time_valid(void) { return valid; }
static bool lite_store_busy(void) { return store_busy; }
static bool lite_holiday_transfer_busy(void) { return holiday_busy; }
static uint32_t lite_personal_todo_selection(uint32_t ts, bool synced) {
    assert(ts==epoch && synced);
    if (window_start && (ts<window_start || ts-window_start>=12U)) return 0U;
    return todo_selection;
}
static uint32_t timestamp(void) { return epoch; }
static uint32_t app_uptime_seconds(void) { return uptime; }
static void set_timestamp(uint32_t ts) { epoch=ts;valid=true;++syncs; }
bool epd_config_read_pending(void) { return false; }
void epd_config_write(epd_config_t *config) { (void)config;++saves; }
static void epd_clock_refresh_invalidate(void) {}
static void epd_display_request(ble_epd_t *e) {
    (void)e;++requests;
}
/* PRODUCTION */
static void packet(uint8_t *p,uint32_t ts) {
    p[1]=ts>>24;p[2]=ts>>16;p[3]=ts>>8;p[4]=ts;p[5]=0;
}
static void sync_and_notify(ble_epd_t *e, uint8_t *p) {
    cmd_sync_time_silent(e,p,6);
    assert(e->initial_notify == (EPD_NOTIFY_TIME | EPD_NOTIFY_MTU));
    e->initial_notify = 0;
}
static void rendered(ble_epd_t *e) {
    e->last_full_clear=e->last_refresh_start=epoch;e->force_full_refresh=false;
}
static void save_config(ble_epd_t *e) {
    uint8_t p[1+EPD_CONFIG_SIZE]={0x90};
    memcpy(p+1,&e->config,EPD_CONFIG_SIZE);cmd_set_config(e,p,sizeof(p));
}
static void change_config(ble_epd_t *e,unsigned offset,uint8_t value) {
    uint8_t p[1+EPD_CONFIG_SIZE]={0x90};
    memcpy(p+1,&e->config,EPD_CONFIG_SIZE);p[1+offset]=value;
    cmd_set_config(e,p,sizeof(p));
}
int main(void) {
    const uint8_t modes[] = {MODE_PICTURE, MODE_TODO};
    for (unsigned i = 0; i < sizeof(modes); ++i) {
        m_epd.config.display_mode = modes[i];
        m_resetreas = 1U;
        load_boot_display();
        assert(m_epd.config.display_mode == modes[i] && m_timestamp == epoch);
        m_resetreas = 0U;
        m_timestamp = 1767225600U; /* Startup initializer, before restoring an anchor. */
        load_boot_display();
        assert(m_epd.config.display_mode == MODE_CALENDAR && m_timestamp == 1767225600U);
    }
    assert(!saves);
    ble_epd_t e={.config={.display_mode=MODE_CALENDAR}};rendered(&e);
    uint8_t p[7]={0};
    ble_epd_on_timer(&e,epoch,false);assert(!requests);
    /* Reconnect calibration within a displayed day changes RTC only. */
    packet(p,epoch+10);sync_and_notify(&e,p);
    assert(syncs==1 && !requests && !saves);
    packet(p,epoch+10);cmd_set_time(&e,p,6);
    assert(syncs==2 && !requests);
    /* Clearing SYNC, including same-day LAST_KNOWN, requests one frame. */
    valid=false;packet(p,epoch+10);sync_and_notify(&e,p);
    assert(valid && requests==1);rendered(&e);
    /* A different local day must refresh even with force_update=false. */
    packet(p,epoch+86400);sync_and_notify(&e,p);
    assert(requests==2);rendered(&e);
    packet(p,epoch-86400);sync_and_notify(&e,p);
    assert(requests==3);rendered(&e);
    /* Clock and split TODO modes remain unsupported on Lite. */
    for(unsigned mode=2;mode<=4;mode++) {
        uptime+=11;packet(p,epoch+1);p[6]=mode;
        cmd_set_time(&e,p,7);
        assert(requests==3 && !saves && e.config.display_mode==MODE_CALENDAR);
    }
    /* A failed frame still gets the existing timer retry. */
    retry=true;packet(p,epoch+1);sync_and_notify(&e,p);
    assert(requests==4);rendered(&e);retry=false;
    /* Never replace a picture, whether calibration clears SYNC or jumps day. */
    e.config.display_mode=MODE_PICTURE;valid=false;
    packet(p,epoch+86400);sync_and_notify(&e,p);assert(requests==4);
    /* A mode switch is an explicit visible edit even within the same day. */
    uptime+=11;packet(p,epoch+1);p[6]=MODE_CALENDAR;cmd_set_time(&e,p,7);
    assert(requests==5 && saves==1 && e.config.display_mode==MODE_CALENDAR);
    rendered(&e);
    /* Same config, recovery pin and full-only interval still persist/ACK via
     * the original backend, without a forced frame or retiring image SRAM. */
    save_config(&e);assert(requests==5 && saves==2);
    change_config(&e,offsetof(epd_config_t,wakeup_pin),16);
    assert(requests==5 && saves==3 && !retires && !loads);
    change_config(&e,offsetof(epd_config_t,full_refresh_minutes),30);
    assert(requests==5 && saves==4 && !retires && !loads);
    /* Changed dates and failed-frame retries survive nonvisual updates. */
    epoch+=86400;save_config(&e);assert(requests==6);rendered(&e);
    retry=true;save_config(&e);assert(requests==7);rendered(&e);retry=false;
    change_config(&e,offsetof(epd_config_t,week_start),1);
    assert(requests==8 && !retires);rendered(&e);
    change_config(&e,offsetof(epd_config_t,mosi_pin),20);
    assert(requests==9 && retires==1 && loads==1);rendered(&e);
    change_config(&e,offsetof(epd_config_t,led_pin),18);
    assert(requests==10 && retires==2 && loads==2);rendered(&e);
    change_config(&e,offsetof(epd_config_t,display_mode),MODE_PICTURE);
    assert(requests==10);rendered(&e);
    change_config(&e,offsetof(epd_config_t,wakeup_pin),17);
    assert(requests==10 && retires==2 && loads==2);
    change_config(&e,offsetof(epd_config_t,display_mode),MODE_CALENDAR);
    assert(requests==11);rendered(&e);
    unsigned saved=saves;
    change_config(&e,offsetof(epd_config_t,display_mode),MODE_CLOCK);
    assert(requests==11 && saves==saved && e.config.display_mode==MODE_CALENDAR);

    uptime+=11;packet(p,epoch+1);p[6]=MODE_TODO;cmd_set_time(&e,p,7);
    assert(e.config.display_mode==MODE_TODO && requests==12);rendered(&e);
    ble_epd_on_timer(&e,epoch,false);epd_lite_todo_process(&e);
    assert(requests==12);
    todo_selection=1U;e.low_battery_screen_active=true;
    ble_epd_on_timer(&e,epoch,false);epd_lite_todo_process(&e);
    assert(requests==12);
    e.low_battery_screen_active=false;

    /* A short visibility window can end before the next tick. Keep the
     * comparison queued through a Flash write and the transfer's ACK. */
    store_busy=true;
    ble_epd_on_timer(&e,epoch,false);epd_lite_todo_process(&e);
    assert(requests==12 && e.lite_todo_check_pending);
    store_busy=false;holiday_busy=true;++epoch;
    epd_lite_todo_process(&e);
    assert(requests==12 && e.lite_todo_check_pending);
    holiday_busy=false;epd_lite_todo_process(&e);
    assert(requests==13 && !e.lite_todo_check_pending);
    e.lite_todo_rendered=todo_selection;rendered(&e);
    ble_epd_on_timer(&e,epoch,false);epd_lite_todo_process(&e);
    assert(requests==13);

    /* A text-only redraw fails before midnight. Its phases still match the
     * previous frame. Keep the uptime backoff and retry after it expires. */
    epoch=(epoch/86400U+1U)*86400U-1U;rendered(&e);
    ble_epd_on_timer(&e,epoch,false);epd_lite_todo_process(&e);
    retry=retry_wait=e.force_full_refresh=true;
    ++epoch;ble_epd_on_timer(&e,epoch,false);epd_lite_todo_process(&e);
    assert(retry && requests==13);
    retry_wait=false;epoch+=10U;ble_epd_on_timer(&e,epoch,false);
    assert(requests==14);

    /* A commit ACK or a Flash lease can still be pending when a queued
     * worker starts. Keep its request alive until both have drained. */
    e.display_queue.pending=e.display_queue.scheduled=true;
    holiday_busy=true;try_start_frame(&e);
    assert(!frames && e.display_queue.pending && !e.display_queue.scheduled);
    holiday_busy=false;store_busy=true;e.display_queue.scheduled=true;try_start_frame(&e);
    assert(!frames && e.display_queue.pending && !e.display_queue.scheduled);
    store_busy=false;e.display_queue.scheduled=true;try_start_frame(&e);assert(frames==1);

    /* A 12 s task overlaps one tick while a frame is in progress. After the
     * panel wait, main must run the pending check before going back to sleep. */
    m_epd.config.display_mode=MODE_TODO;
    retry=retry_wait=false;
    window_start=epoch+3U;todo_selection=2U;
    unsigned before=requests;
    ble_epd_on_timer(&m_epd,epoch,false);epd_lite_todo_process(&m_epd);
    assert(requests==before);
    epoch+=10U;m_epd.is_refreshing=true;
    ble_epd_on_timer(&m_epd,epoch,false);epd_lite_todo_process(&m_epd);
    assert(requests==before && m_epd.lite_todo_check_pending);
    ++epoch;m_epd.is_refreshing=false;
    store_busy=true;idle_state_handle();assert(sleeps==1);
    store_busy=false;idle_state_handle();assert(sleeps==1);
    epd_lite_todo_process(&m_epd);
    assert(requests==before+1U && !m_epd.lite_todo_check_pending);
    m_epd.lite_todo_rendered=todo_selection;
    idle_state_handle();assert(sleeps==2);
    epoch+=9U;ble_epd_on_timer(&m_epd,epoch,false);epd_lite_todo_process(&m_epd);
    assert(requests==before+2U);
    puts("PASS: Lite TODO waits for panel/Flash/ACK, preserves midnight retry and skips unchanged frames");
    /* A short packet must not write the RTC. Five bytes imply UTC+8, and
     * the optional sixth byte is a signed offset from UTC. */
    unsigned prior_syncs = syncs;
    ble_epd_t clock_device = {.config={.display_mode=MODE_PICTURE}};
    packet(p,1767225600U);
    p[5]=(uint8_t)-5;
    cmd_set_time(&clock_device,p,4);
    cmd_sync_time_silent(&clock_device,p,4);
    assert(syncs==prior_syncs);
    cmd_set_time(&clock_device,p,5);
    assert(syncs==prior_syncs+1U && epoch==1767225600U+8U*3600U);
    sync_and_notify(&clock_device,p);
    assert(syncs==prior_syncs+2U && epoch==1767225600U-5U*3600U);
    puts("PASS: short time packets, default UTC+8 and signed UTC-5 across midnight");
}
'''
out=ROOT/'_build/host_tests';out.mkdir(parents=True,exist_ok=True)
generated=out/'lite_sync_refresh_generated.c'
generated.write_text(fixture.replace('/* PRODUCTION */',production),encoding='utf-8')
exe=out/'lite_sync_refresh.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC','gcc'))+[
    '-Wall','-Werror','-std=c11','-DEPD_PROFILE_LITE=1','-IEPD/app','-IEPD/service',
    '-IEPD/board','-IGUI',str(generated),'EPD/app/epd_refresh_policy.c','-o',str(exe)],cwd=ROOT,check=True)
subprocess.run([str(exe)],check=True)
