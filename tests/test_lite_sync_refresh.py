"""Run production time commands and scheduling to avoid reconnect-only redraws."""
import os
from pathlib import Path
import re
import shlex
import subprocess

ROOT=Path(__file__).resolve().parents[1]
source='\n'.join((ROOT/p).read_text(encoding='utf-8') for p in (
    'EPD/service/epd_service_cmd.c','EPD/service/EPD_service.c'))
def function(name):
    match=re.search(r'(?:static )?(?:bool|void|uint32_t) '+name+r'\([^;]+?\{',source)
    assert match,name
    end,depth=match.end(),1
    while depth:
        depth+=(source[end]=='{')-(source[end]=='}');end+=1
    return source[match.start():end]
production='\n'.join(function(n) for n in ('epd_parse_time_payload',
    'epd_config_apply','epd_update_display_mode','ble_epd_on_timer',
    'cmd_set_config','cmd_set_time','cmd_sync_time_silent'))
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
#define LOW_BATTERY_POLL_INTERVAL_S 10U
#define EPD_ANNOTATIONS_RX_TIMEOUT_S 10U
typedef struct {
    epd_config_t config;
    struct { bool transfer_active; } transfer_ctx;
    bool force_full_refresh,is_refreshing,low_battery_screen_active;
    bool battery_poll_pending,battery_blink_pending,annotations_rx_abort_requested;
    uint32_t last_set_time_ts,last_full_clear,last_refresh_start,annotations_rx_last_activity;
} ble_epd_t;
static uint32_t epoch=1794441600U,uptime=100;
static bool valid=true,retry;
static unsigned requests,saves,syncs;
static unsigned retires,loads;
static bool epd_config_validate(const epd_config_t *cfg) {
    return cfg->display_mode<=MODE_CALENDAR && cfg->week_start<=6U;
}
static void epd_panel_retire(ble_epd_t *e) { (void)e; ++retires; }
static void EPD_GPIO_Load(epd_config_t *cfg) { (void)cfg; ++loads; }
static bool resource_protocol_entered(void) { return false; }
static bool epd_resources_ready(void) { return true; }
static bool calendar_annotations_rx_active(void) { return false; }
static bool epd_display_retry_scheduled(void) { return retry; }
static bool epd_display_retry_waiting(void) { return false; }
static void epd_display_retry_reset(void) { retry=false; }
static bool todo_items_ready(void) { return true; }
static bool todo_items_selection_changed(uint32_t ts) { (void)ts;return false; }
static bool lite_time_valid(void) { return valid; }
static uint32_t timestamp(void) { return epoch; }
static uint32_t app_uptime_seconds(void) { return uptime; }
static void set_timestamp(uint32_t ts) { epoch=ts;valid=true;++syncs; }
bool epd_config_read_pending(void) { return false; }
void epd_config_write(epd_config_t *config) { (void)config;++saves; }
static void epd_clock_refresh_invalidate(void) {}
static void epd_send_time(ble_epd_t *e) { (void)e; }
static void epd_send_mtu(ble_epd_t *e) { (void)e; }
static void epd_display_request(ble_epd_t *e,uint32_t ts) {
    (void)e;assert(ts==epoch);++requests;
}
/* PRODUCTION */
static void packet(uint8_t *p,uint32_t ts) {
    p[1]=ts>>24;p[2]=ts>>16;p[3]=ts>>8;p[4]=ts;p[5]=0;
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
    ble_epd_t e={.config={.display_mode=MODE_CALENDAR}};rendered(&e);
    uint8_t p[7]={0};
    ble_epd_on_timer(&e,epoch,false);assert(!requests);
    /* Reconnect calibration within a displayed day changes RTC only. */
    packet(p,epoch+10);cmd_sync_time_silent(&e,p,6);
    assert(syncs==1 && !requests && !saves);
    packet(p,epoch+10);cmd_set_time(&e,p,6);
    assert(syncs==2 && !requests);
    /* Clearing SYNC, including same-day LAST_KNOWN, requests one frame. */
    valid=false;packet(p,epoch+10);cmd_sync_time_silent(&e,p,6);
    assert(valid && requests==1);rendered(&e);
    /* A different local day must refresh even with force_update=false. */
    packet(p,epoch+86400);cmd_sync_time_silent(&e,p,6);
    assert(requests==2);rendered(&e);
    packet(p,epoch-86400);cmd_sync_time_silent(&e,p,6);
    assert(requests==3);rendered(&e);
    /* Legacy mode 2..5 cannot switch lite or force a same-day redraw. */
    for(unsigned mode=2;mode<=5;mode++) {
        uptime+=11;packet(p,epoch+1);p[6]=mode;
        cmd_set_time(&e,p,7);
        assert(requests==3 && !saves && e.config.display_mode==MODE_CALENDAR);
    }
    /* A failed frame still gets the existing timer retry. */
    retry=true;packet(p,epoch+1);cmd_sync_time_silent(&e,p,6);
    assert(requests==4);rendered(&e);retry=false;
    /* Never replace a picture, whether calibration clears SYNC or jumps day. */
    e.config.display_mode=MODE_PICTURE;valid=false;
    packet(p,epoch+86400);cmd_sync_time_silent(&e,p,6);assert(requests==4);
    /* A mode switch is an explicit visible edit even within the same day. */
    uptime+=11;packet(p,epoch+1);p[6]=MODE_CALENDAR;cmd_set_time(&e,p,7);
    assert(requests==5 && saves==1 && e.config.display_mode==MODE_CALENDAR);
    rendered(&e);
    /* Same config, recovery pin and full-only interval still persist/ACK via
     * the original backend, without a forced frame or retiring image SRAM. */
    save_config(&e);assert(requests==5 && saves==2);
    change_config(&e,offsetof(epd_config_t,wakeup_pin),14);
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
    change_config(&e,offsetof(epd_config_t,wakeup_pin),15);
    assert(requests==10 && retires==2 && loads==2);
    change_config(&e,offsetof(epd_config_t,display_mode),MODE_CALENDAR);
    assert(requests==11);rendered(&e);
    unsigned saved=saves;
    change_config(&e,offsetof(epd_config_t,display_mode),MODE_CLOCK);
    assert(requests==11 && saves==saved && e.config.display_mode==MODE_CALENDAR);
    puts("PASS: same-day sync avoids redraw; SYNC/date/mode/retry still refresh; pictures preserved");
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
