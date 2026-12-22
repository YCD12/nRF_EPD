"""Exercise the production disconnect worker with pending display work intact."""
import os
from pathlib import Path
import re
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
source = (ROOT / 'EPD/service/EPD_service.c').read_text(encoding='utf-8')
match = re.search(r'static void epd_connection_process\([^;]+?\{', source)
assert match
end, depth = match.end(), 1
while depth:
    depth += (source[end] == '{') - (source[end] == '}')
    end += 1
worker = source[match.start():end]
retire_match = re.search(r'void epd_panel_retire\([^;]+?\{', source)
assert retire_match
end, depth = retire_match.end(), 1
while depth:
    depth += (source[end] == '{') - (source[end] == '}')
    end += 1
acquire_start = source.index('void epd_panel_acquire(')
acquire_end = source.index('\n}', acquire_start) + 2
worker = source[acquire_start:acquire_end] + '\n' + source[retire_match.start():end] + '\n' + worker
fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "epd_features.h"
#define BLE_CONN_HANDLE_INVALID UINT16_MAX
#define MODE_PICTURE 0
#define EPD_IMAGE_RX_TIMEOUT_S 30U
#define CRITICAL_REGION_ENTER()
#define CRITICAL_REGION_EXIT()
typedef struct panel panel_t;
typedef struct { void (*sleep)(panel_t *); } driver_t;
struct panel { driver_t *drv; };
typedef struct {
    panel_t *epd;
    bool disconnect_pending, gpio_connection_ref, picture_entry_pending, connect_blink_pending;
    bool bulk_reply_pending, force_full_refresh, is_refreshing;
    struct { bool transfer_active, expired, prepared; } transfer_ctx;
    struct { unsigned display_mode; } config;
    struct { bool pending; } display_queue;
    uint16_t conn_handle;
    uint32_t image_last_activity;
} ble_epd_t;
static unsigned requests, refs, sleeps;
static uint32_t uptime;
static void EPD_ClearBusyAbort(void) {}
static void epd_clock_refresh_invalidate(void) {}
static void EPD_GPIO_Init(void) { ++refs; }
static void EPD_GPIO_Uninit(void) { assert(refs); --refs; }
#define EPD_LED_BLINK() ((void)0)
static void EPD_LED_ReleaseRGB(void) {}
static uint32_t app_uptime_seconds(void) { return uptime; }
static void epd_display_request(ble_epd_t *e) {
    e->display_queue.pending = true; ++requests;
}
static void sleep_panel(panel_t *p) { (void)p; assert(refs); ++sleeps; }
/* WORKER */
int main(void) {
    driver_t drv = {sleep_panel};
    panel_t panel = {&drv};
    ble_epd_t e = {.epd=&panel, .disconnect_pending=true,
        .gpio_connection_ref=true, .conn_handle=BLE_CONN_HANDLE_INVALID,
        .config={1}};
    refs=1;
    epd_connection_process(&e);
    assert(!refs && sleeps==1 && !e.epd && !e.disconnect_pending);
    assert(requests == 0U);
    /* A queued time/config/holiday/SYNC change survives disconnect. */
    e.display_queue.pending=true; e.disconnect_pending=true;
    unsigned before=requests;
    epd_connection_process(&e);
    assert(e.display_queue.pending);
    assert(requests == before);
    /* A failed frame's retry marker must not be consumed by this worker;
     * a frame already displayed needs no extra request either. */
    e.display_queue.pending=false; e.force_full_refresh=true;
    e.disconnect_pending=true; before=requests;
    epd_connection_process(&e);
    assert(e.force_full_refresh);
    assert(requests == before);
    /* An interrupted session in calendar mode still requests recovery. */
    e.disconnect_pending=true; e.transfer_ctx.transfer_active=true;
    before=requests; epd_connection_process(&e);
    assert(requests==before+1 && !e.transfer_ctx.transfer_active);
    assert(!e.transfer_ctx.expired);
    /* Preserve the physical picture on disconnect and timeout. */
    e.config.display_mode=MODE_PICTURE; e.disconnect_pending=true;
    e.transfer_ctx.transfer_active=true; before=requests;
    epd_connection_process(&e); assert(requests==before);
    e.transfer_ctx.transfer_active=true; uptime=30;
    epd_connection_process(&e);
    assert(requests==before && !e.transfer_ctx.transfer_active);
    assert(e.transfer_ctx.expired);
    e.config.display_mode=1; e.transfer_ctx.transfer_active=true;
    epd_connection_process(&e); assert(requests==before+1);
    e.transfer_ctx.transfer_active=false; e.conn_handle=1;
    before=requests; epd_connection_process(&e);
    assert(!refs && requests==before); /* A read-only connection has no lease. */
    epd_panel_acquire(&e); e.epd=&panel;
    assert(refs==1 && e.image_last_activity==uptime);
    uptime+=30; epd_connection_process(&e);
    assert(!refs && !e.epd && requests==before); /* Bare INIT expires quietly. */
    e.disconnect_pending=true;
    epd_connection_process(&e);
    assert(!e.transfer_ctx.expired);
    puts("PASS: disconnect preserves queued/retry work without redundant refresh");
}
'''
out = ROOT / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
generated = out / 'lite_disconnect_generated.c'
generated.write_text(fixture.replace('/* WORKER */', worker), encoding='utf-8')
for profile in ('FULL', 'LITE'):
    exe = out / f'test_disconnect_{profile.lower()}.exe'
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-Wall', '-Werror', '-std=c11', f'-DEPD_PROFILE_{profile}=1', '-IEPD/app',
        str(generated), '-o', str(exe)], cwd=ROOT, check=True)
    subprocess.run([str(exe)], check=True)
