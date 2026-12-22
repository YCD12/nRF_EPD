"""Execute real user-sleep, entry and final panel/GPIO cleanup for both profiles."""
import os
from pathlib import Path
import re
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]


def function(path, name):
    source = (ROOT / path).read_text(encoding='utf-8')
    match = re.search(r'(?:static )?(?:void|bool) ' + name + r'\([^;]+?\{', source)
    assert match, name
    end, depth = match.end(), 1
    while depth:
        depth += (source[end] == '{') - (source[end] == '}')
        end += 1
    return source[match.start():end]


fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "epd_features.h"
#include "EPD_config.h"
#include "epd_cmd_policy.h"
#define NRF_GPIO_PIN_NOPULL 0
#define NRF_GPIO_PIN_SENSE_HIGH 1
#define NRF_PWR_MGMT_CONFIG_USE_SCHEDULER 1
#define NRF_LOG_DEBUG(...) ((void)0)
#define NRF_LOG_INFO(...) ((void)0)
#define NRF_LOG_FINAL_FLUSH() ((void)0)
#define ASSERT assert
#define APP_ERROR_CHECK(result) assert((result) == 0)
typedef enum {
    NRF_PWR_MGMT_SHUTDOWN_GOTO_SYSOFF, NRF_PWR_MGMT_SHUTDOWN_STAY_IN_SYSOFF,
    NRF_PWR_MGMT_SHUTDOWN_GOTO_DFU, NRF_PWR_MGMT_SHUTDOWN_RESET,
    NRF_PWR_MGMT_SHUTDOWN_CONTINUE
} nrf_pwr_mgmt_shutdown_t;
typedef nrf_pwr_mgmt_shutdown_t nrf_pwr_mgmt_evt_t;
typedef uint32_t ret_code_t;
typedef struct panel panel_t;
typedef struct { void (*sleep)(const panel_t *); } driver_t;
struct panel { const driver_t *drv; };
typedef struct {
    epd_config_t config;
    const panel_t *epd;
    bool gpio_connection_ref, is_refreshing;
} ble_epd_t;
static ble_epd_t m_epd;
static bool saved, high;
static bool m_shutdown_started, m_sysoff_mtx, interrupt_reset;
static nrf_pwr_mgmt_evt_t m_pwr_mgmt_evt;
#if !EPD_IS_LITE
static volatile bool m_reset_pending;
static unsigned flash_sleeps, ipsr;
#define __get_IPSR() ipsr
static void fm25q04b_sleep(void) { ++flash_sleeps; }
#endif
static unsigned refs, sleep_calls, releases, wakes, leds, requests, reads, inputs, replies;
static void panel_sleep(const panel_t *p) { assert(p && refs); ++sleep_calls; }
static const driver_t drv={panel_sleep};
static const panel_t panel={&drv};
static void EPD_ClearBusyAbort(void) {}
static void EPD_GPIO_Uninit(void) { assert(refs); --refs; ++releases; }
#define EPD_LED_OFF() (++leds)
#define EPD_LED_ReleaseRGB() ((void)0)
static void nrf_gpio_cfg_sense_input(unsigned pin,unsigned pull,unsigned level) {
    assert(pin==16 && pull==0 && level==1); ++wakes;
}
static void nrf_gpio_cfg_input(unsigned pin,unsigned pull) {
    assert(pin==16 && pull==0);++inputs;
}
static unsigned nrf_gpio_pin_read(unsigned pin) { assert(pin==16);++reads;return high; }
bool epd_config_is_saved(const epd_config_t *cfg) { assert(cfg==&m_epd.config);return saved; }
static unsigned ble_epd_string_send(ble_epd_t *e,uint8_t *p,uint16_t n) {
    assert(e==&m_epd && n==13 && !memcmp(p,"sleep=invalid",n));++replies;return 0;
}
static void app_feed_wdt(void) {}
static void cmd_sys_reset(ble_epd_t *, uint8_t *, uint16_t);
static void nrf_delay_ms(unsigned ms) {
    assert(ms == 100U);
    if (interrupt_reset) {
        uint8_t command = EPD_CMD_SYS_RESET;
        assert(epd_cmd_is_urgent(command) && m_epd.is_refreshing);
        cmd_sys_reset(&m_epd, &command, sizeof(command));
        assert(requests == 0U); /* IRQ must not claim the SDK shutdown slot. */
    }
}
static bool nrf_mtx_trylock(bool *lock) {
    if (*lock) return false;
    *lock = true;
    return true;
}
static void nrf_mtx_unlock(bool *lock) { *lock = false; }
static void scheduler_shutdown_handler(void *data, uint16_t length) { (void)data; (void)length; }
static ret_code_t app_sched_event_put(void *data, uint16_t length, void (*handler)(void *, uint16_t)) {
    assert(data == NULL && !length && handler == scheduler_shutdown_handler);
    requests++;
    return 0;
}
/* PRODUCTION */
static void reset(void) {
    memset(&m_epd,0,sizeof(m_epd));memset(&m_epd.config,255,sizeof(m_epd.config));
    m_epd.epd=&panel;m_epd.gpio_connection_ref=true;refs=1;
    saved=true;high=false;
    m_shutdown_started = m_sysoff_mtx = interrupt_reset = false;
#if !EPD_IS_LITE
    m_reset_pending = false;
#endif
    sleep_calls=releases=wakes=leds=requests=reads=inputs=replies=0;
}
int main(void) {
    uint8_t q=0x92;
    reset(); /* Default wakeup=0xFF. */
    cmd_sys_sleep(&m_epd,&q,1);
    assert(requests==(EPD_IS_LITE?0U:1U));
#if EPD_IS_LITE
    assert(replies==1 && refs==1 && !sleep_calls && !reads);
    reset();m_epd.config.wakeup_pin=12;
    cmd_sys_sleep(&m_epd,&q,1);assert(!requests && replies==1 && !reads);
    reset();m_epd.config.wakeup_pin=m_epd.config.mosi_pin=16;
    cmd_sys_sleep(&m_epd,&q,1);assert(!requests && replies==1 && !reads);
    reset();m_epd.config.wakeup_pin=16;saved=false;
    cmd_sys_sleep(&m_epd,&q,1);assert(!requests && replies==1 && !reads);
    reset();m_epd.config.wakeup_pin=16;high=true;
    cmd_sys_sleep(&m_epd,&q,1);assert(!requests && replies==1 && reads==1);
#endif
    reset();m_epd.config.wakeup_pin=16;
    cmd_sys_sleep(&m_epd,&q,1);assert(requests==1 && !replies);
    assert(!sleep_calls && refs==1); /* lite cleanup is deferred, full unchanged. */
    if(EPD_IS_LITE) assert(!wakes && !leds);
    /* Simulate main reaching the final phase after accepted NVM drains. */
    ble_epd_sleep_prepare(&m_epd);
    assert(wakes==(EPD_IS_LITE?1U:2U));
    assert(sleep_calls==(EPD_IS_LITE?1U:0U));
    assert(refs==(EPD_IS_LITE?0U:1U));
    ble_epd_sleep_prepare(&m_epd);
    assert(sleep_calls==(EPD_IS_LITE?1U:0U)); /* idempotent panel/ref release */
    reset();m_epd.epd=NULL; /* INIT failed but connection still owns GPIO. */
    ble_epd_sleep_prepare(&m_epd);
    assert(!sleep_calls && releases==(EPD_IS_LITE?1U:0U) && !wakes);
    reset();m_epd.epd=NULL;m_epd.gpio_connection_ref=false;refs=0;
    ble_epd_sleep_prepare(&m_epd);assert(!sleep_calls && !releases);
    /* Critical battery bypasses the user guard, even without a wakeup pin. */
#if !EPD_IS_LITE
    flash_sleeps = 0;
#endif
    reset();sleep_mode_enter();assert(requests==1);
#if !EPD_IS_LITE
    assert(flash_sleeps == 1);
    reset();ipsr=1;sleep_mode_enter();ipsr=0;
    assert(requests==1 && flash_sleeps==1);
#endif
    reset();q=EPD_CMD_SYS_RESET;
    cmd_sys_reset(&m_epd,&q,1);
#if !EPD_IS_LITE
    assert(!requests);
    app_process_reset();
    assert(requests == 1U && m_pwr_mgmt_evt == NRF_PWR_MGMT_SHUTDOWN_RESET);

    reset();
    m_epd.is_refreshing = true;
    interrupt_reset = true;
    epd_shutdown_critical_battery(&m_epd);
    assert(requests == 1U && m_pwr_mgmt_evt == NRF_PWR_MGMT_SHUTDOWN_GOTO_SYSOFF && !refs);
    app_process_reset(); /* SDK first-wins remains System OFF after leaving the worker. */
    assert(requests == 1U && m_pwr_mgmt_evt == NRF_PWR_MGMT_SHUTDOWN_GOTO_SYSOFF);
    puts("PASS: BLE reset during the critical worker defers until System OFF owns the SDK slot");
#else
    assert(requests == 1U && m_pwr_mgmt_evt == NRF_PWR_MGMT_SHUTDOWN_RESET);
#endif
    puts("PASS: user sleep recovery guard; main-only/idempotent panel/GPIO shutdown; critical battery");
}
'''
production = '\n'.join([
    function('SDK/17.1.0_ddde560/components/libraries/pwr_mgmt/nrf_pwr_mgmt.c', 'nrf_pwr_mgmt_shutdown'),
    '#if EPD_IS_LITE\n' + function('EPD/service/EPD_service.c', 'epd_panel_retire') + '\n#endif',
    function('EPD/app/lite_broadcast.c', 'lite_broadcast_wakeup_valid'),
    function('EPD/service/EPD_service.c', 'ble_epd_sleep_prepare'),
    function('main.c', 'sleep_mode_enter'),
    '#if !EPD_IS_LITE\n' + '\n'.join(function('main.c', name) for name in ('app_request_reset', 'app_process_reset')) + '\n#endif',
    function('EPD/service/epd_service_cmd.c', 'cmd_sys_sleep'),
    function('EPD/service/epd_service_cmd.c', 'cmd_sys_reset'),
    function('EPD/service/epd_service_display.c', 'epd_shutdown_critical_battery'),
])
out = Path(os.environ.get('HOST_TEST_OUT', ROOT / '_build/host_tests')).resolve()
out.mkdir(parents=True, exist_ok=True)
generated = out / 'lite_sleep_generated.c'
generated.write_text(fixture.replace('/* PRODUCTION */', production), encoding='utf-8')
for profile in ('FULL', 'LITE'):
    exe = out / f'test_sleep_{profile.lower()}.exe'
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-Wall', '-Werror', '-Wno-unused-function', '-std=c11', f'-DEPD_PROFILE_{profile}=1',
        '-IEPD/app', '-IEPD/board', '-IEPD/service', str(generated), '-o', str(exe)], cwd=ROOT, check=True)
    subprocess.run([str(exe)], check=True)
