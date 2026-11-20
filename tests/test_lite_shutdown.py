"""Compile the production shutdown observer/pump with delayed storage shims."""
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
source = (root / 'main.c').read_text(encoding='utf-8')


def function(signature):
    start = source.index(signature)
    end = source.index('{', start) + 1
    depth = 1
    while depth:
        depth += (source[end] == '{') - (source[end] == '}')
        end += 1
    return source[start:end]


fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
typedef unsigned nrf_pwr_mgmt_evt_t;
enum { NRF_PWR_MGMT_SHUTDOWN_CONTINUE=4 };
static volatile bool m_lite_shutdown_pending;
static bool m_lite_shutdown_draining, m_lite_shutdown_ready, m_lite_adv_restart=true;
static bool config_busy, store_busy, time_ready;
static unsigned cancelled, prepared, sleeping, continued, m_epd;
static uint32_t timestamp(void) { return 1794441600; }
static uint32_t app_uptime_seconds(void) { return 100; }
static bool epd_config_busy(void) { return config_busy; }
static bool lite_store_busy(void) { return store_busy; }
static void lite_holiday_disconnected(void) { ++cancelled; }
static void lite_time_prepare_shutdown(uint32_t epoch,uint32_t now) {
    assert(epoch==timestamp() && now==100);++prepared;
}
static bool lite_time_shutdown_ready(uint32_t epoch,uint32_t now) {
    assert(epoch==timestamp() && now==100);return time_ready;
}
static void ble_epd_sleep_prepare(unsigned *epd) {
    assert(epd==&m_epd && !m_lite_shutdown_ready);++sleeping;
}
static void nrf_pwr_mgmt_shutdown(unsigned op) {
    assert(op==NRF_PWR_MGMT_SHUTDOWN_CONTINUE && m_lite_shutdown_ready && sleeping);++continued;
}
/* PRODUCTION */
int main(void) {
    for(unsigned event=0;event<4;event++) { /* SYSOFF/STAYOFF/DFU/RESET */
        m_lite_shutdown_pending=m_lite_shutdown_draining=m_lite_shutdown_ready=false;
        cancelled=prepared=sleeping=continued=0;m_lite_adv_restart=true;
        lite_shutdown_process();assert(!prepared && !continued);
        assert(!lite_shutdown_handler(event) && m_lite_shutdown_pending);
        config_busy=true;store_busy=true;time_ready=false;
        lite_shutdown_process();assert(cancelled==1 && prepared==1 && !m_lite_adv_restart);
        assert(!continued && !lite_shutdown_handler(event));
        config_busy=false;lite_shutdown_process();assert(!continued);
        store_busy=false;lite_shutdown_process();assert(!continued);
        time_ready=true;lite_shutdown_process();
        assert(cancelled==1 && prepared==1 && sleeping==1 && continued==1);
        assert(lite_shutdown_handler(event));
    }
    puts("PASS: SYSOFF/reset/DFU wait for config, Flash, time anchor; cancel upload once; suppress advertising");
}
'''
production = function('static bool lite_shutdown_handler(') + '\n' + function('static void lite_shutdown_process(')
out = root / os.environ.get('HOST_TEST_OUT', '_build/lite_shutdown_tests')
out.mkdir(parents=True, exist_ok=True)
generated = out / 'shutdown.c'
generated.write_text(fixture.replace('/* PRODUCTION */', production), encoding='utf-8')
binary = out / 'shutdown.exe'
subprocess.run([os.environ.get('HOST_CC', 'gcc'), '-std=c11', '-Wall', '-Werror',
                str(generated), '-o', str(binary)], check=True)
subprocess.run([str(binary)], check=True)
