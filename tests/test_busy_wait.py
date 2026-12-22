"""Run production BUSY and fixed waits with simulated RTC, BLE wakeups and SDK faults.

This verifies control flow and wake bounds, not electrical power consumption.
"""
import os
from pathlib import Path
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
source = (ROOT / 'EPD/hal/EPD_driver.c').read_text(encoding='utf-8')
start = source.index('APP_TIMER_DEF(m_busy_poll_timer);')
end = source.index('\n}\n', source.index('bool EPD_WaitBusy(', start)) + 3
routine = source[start:end]
fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include "epd_features.h"
#define NRF_SUCCESS 0U
#define APP_TIMER_CLOCK_FREQ 32768U
#define APP_TIMER_CONFIG_RTC_FREQUENCY 1U
#define APP_TIMER_MODE_REPEATED 1U
#define APP_TIMER_TICKS(ms) (((ms)*16384U+500U)/1000U)
#define NRF_LOG_DEBUG(...) ((void)0)
#define NRF_LOG_INFO(...) ((void)0)
#define NRF_LOG_WARNING(...) ((void)0)
#define EPD_BUSY_PIN 12U
#define digitalRead(pin) (busy ? 0U : 1U)
static bool busy, m_busy_abort;
static uint64_t elapsed, release_at, abort_at, last_feed;
static unsigned sleeps, delays, feeds;
static uint32_t base_ticks;
static void advance(uint32_t us) {
    elapsed += us;
    assert(elapsed < 70000000U); /* Detect deadlock or an unbounded sleep. */
    if (release_at && elapsed >= release_at) busy=false;
    if (abort_at && elapsed >= abort_at) m_busy_abort=true;
}
static uint32_t app_timer_cnt_get(void) {
    return (base_ticks + (uint32_t)(elapsed*16384U/1000000U)) & 0xFFFFFFU;
}
static uint32_t app_timer_cnt_diff_compute(uint32_t a,uint32_t b) {
    return (a-b)&0xFFFFFFU;
}
static void app_feed_wdt(void) {
    assert(elapsed-last_feed <= 511000U); last_feed=elapsed; ++feeds;
}
static void nrf_delay_ms(unsigned ms) { ++delays; advance(ms*1000U); }
typedef unsigned app_timer_id_t;
#define APP_TIMER_DEF(name) static const app_timer_id_t name=1U
static unsigned ipsr, primask, basepri, faultmask;
#define __get_IPSR() ipsr
#define __get_PRIMASK() primask
#define __get_BASEPRI() basepri
#define __get_FAULTMASK() faultmask
static unsigned creates, starts, stops, fail, ble_wakes;
static bool active, release_on_arm;
static void (*handler)(void *);
static unsigned app_timer_create(const app_timer_id_t *id,unsigned mode,void (*fn)(void *)) {
    assert(*id==1 && mode==1); ++creates;
    if (fail==1) return 1;
    handler=fn; return NRF_SUCCESS;
}
static unsigned app_timer_start(app_timer_id_t id,uint32_t ticks,void *ctx) {
    assert(id==1 && ticks==164 && ctx==NULL); ++starts;
    active=true; /* app_timer2 mutates end_val even on queue failure. */
    if (release_on_arm) busy=false;
    return fail==2 ? 1U : NRF_SUCCESS;
}
static unsigned app_timer_stop(app_timer_id_t id) {
    assert(id==1); ++stops; active=false;
    return fail==3 ? 1U : NRF_SUCCESS;
}
static void nrf_pwr_mgmt_run(void) {
    assert(active && !ipsr && !primask && !basepri && !faultmask);
    ++sleeps;
    if (ble_wakes) { --ble_wakes; advance(500U); }
    else { advance(10010U); handler(NULL); }
}
/* ROUTINE */
static void reset(void) {
    busy=true; m_busy_abort=false;
    elapsed=release_at=abort_at=last_feed=0;
    sleeps=delays=feeds=0; base_ticks=0;
    creates=starts=stops=fail=ble_wakes=0;
    active=release_on_arm=false; ipsr=primask=basepri=faultmask=0;
    m_busy_poll_created=m_busy_poll_unavailable=false;
}
int main(void) {
    reset();
    EPD_DelayMs(10);
    assert(elapsed==10000 && delays==1 && !starts);
    for (unsigned ms=50; ms<=200; ms*=2) {
        reset(); base_ticks=0xFFFF00; ble_wakes=23; abort_at=1000;
        EPD_DelayMs(ms);
        assert(elapsed>=ms*1000U && elapsed<ms*1000U+10200U && !active);
#if !APP_TIMER_CONFIG_USE_SCHEDULER && !defined(USE_SYSVIEW)
        assert(!delays && sleeps>23 && stops==1 && m_busy_abort);
        /* The same timer must remain usable in both directions. */
        abort_at=0; m_busy_abort=false; release_at=elapsed+10000;
        assert(EPD_WaitBusy(0,1000) && !active);
        EPD_DelayMs(100);
        assert(creates==1 && starts==3 && stops==3 && !active);
#else
        assert(!starts && !sleeps && delays==1);
#endif
    }
#if !APP_TIMER_CONFIG_USE_SCHEDULER && !defined(USE_SYSVIEW)
    for (unsigned f=1; f<=3; ++f) {
        reset(); fail=f; EPD_DelayMs(100);
        assert(elapsed>=100000 && !active);
        if (f<3) assert(delays==1 && !sleeps);
        fail=0; unsigned before=starts;
        EPD_DelayMs(50);
        assert(!active && (f==1 ? starts>before : starts==before));
    }
    reset(); ipsr=1; EPD_DelayMs(100);
    assert(!starts && delays==1 && elapsed==100000);
    reset(); primask=1; EPD_DelayMs(200);
    assert(!starts && delays==1 && elapsed==200000);
#endif
    reset(); busy=false;
    assert(EPD_WaitBusy(0,1000) && !sleeps && !delays);
    reset(); m_busy_abort=true;
    assert(!EPD_WaitBusy(0,1000) && !sleeps && !delays);
    reset(); release_at=1234000;
    assert(EPD_WaitBusy(0,2000) && feeds==2);
#if !APP_TIMER_CONFIG_USE_SCHEDULER && !defined(USE_SYSVIEW)
    assert(!delays && sleeps==124 && starts==1 && stops==1 && !active);
    /* A second wait reuses the timer, and an already released BUSY never arms. */
    busy=true; release_at=elapsed+1000;
    assert(EPD_WaitBusy(0,1000) && creates==1 && starts==2 && stops==2);
    reset(); release_on_arm=true;
    assert(EPD_WaitBusy(0,1000) && !sleeps && stops==1 && !active);
    reset(); release_at=abort_at=10000;
    assert(!EPD_WaitBusy(0,1000) && stops==1 && !active);
    reset(); abort_at=25000;
    assert(!EPD_WaitBusy(0,1000) && elapsed<36000 && stops==1);
    reset(); ble_wakes=40; release_at=600000;
    assert(EPD_WaitBusy(0,1000) && feeds==1 && !delays && sleeps>60);
    /* Both START and STOP failures latch polling fallback; do not restart a
     * timer whose SDK queue membership may be uncertain. */
    for (unsigned f=1; f<=3; ++f) {
        reset(); fail=f; release_at=20000;
        assert(EPD_WaitBusy(0,1000) && !active);
        if (f<=2) assert(!sleeps && delays);
        unsigned before=starts;
        if (f==1) { fail=0; } /* create failure is safe to retry */
        busy=true; release_at=elapsed+20000;
        assert(EPD_WaitBusy(0,1000) && !active);
        if (f>=2) assert(starts==before && delays);
    }
    for (unsigned mask=0; mask<4; ++mask) {
        reset(); release_at=10000;
        if (mask==0) ipsr=1;
        if (mask==1) primask=1;
        if (mask==2) basepri=1;
        if (mask==3) faultmask=1;
        assert(EPD_WaitBusy(0,1000) && !sleeps && delays && !starts);
    }
#else
    assert(!sleeps && delays);
    reset(); release_at=abort_at=1000;
    assert(!EPD_WaitBusy(0,1000) && !starts);
#endif
    reset();
    assert(!EPD_WaitBusy(0,40) && elapsed>=40000 && elapsed<51000);
    reset(); release_at=40000;
    assert(EPD_WaitBusy(0,40)); /* Release at deadline is success. */
    reset(); base_ticks=0xFFFF00; release_at=600000;
    assert(EPD_WaitBusy(0,1000) && feeds==1);
    reset();
    assert(!EPD_WaitBusy(0,65535) && feeds>=128);
#if !APP_TIMER_CONFIG_USE_SCHEDULER && !defined(USE_SYSVIEW)
    assert(!active && stops==1 && sleeps<6600 && !delays);
#endif
    puts("PASS: fixed delays and BUSY sleep/release/abort/deadline/wrap/WDT/SDK fallback");
}
'''
out = ROOT / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
generated = out / 'busy_wait_generated.c'
generated.write_text(fixture.replace('/* ROUTINE */', routine), encoding='utf-8')
for profile, scheduled, profiling in [('FULL', 0, False), ('LITE', 0, False),
                                      ('LITE', 1, False), ('LITE', 0, True),
                                      ('FULL', 1, False), ('FULL', 0, True)]:
    exe = out / f'test_busy_{profile.lower()}_{scheduled}_{profiling}.exe'
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-Wall', '-Werror', '-Wno-unused-function', '-std=c11',
        f'-DEPD_PROFILE_{profile}=1', f'-DAPP_TIMER_CONFIG_USE_SCHEDULER={scheduled}',
        *(['-DUSE_SYSVIEW=1'] if profiling else []),
        '-IEPD/app', str(generated), '-o', str(exe)], cwd=ROOT, check=True)
    subprocess.run([str(exe)], check=True)
