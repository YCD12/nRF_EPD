"""Inject lost END/STOPPED events into the production synchronous SPIM path."""
from pathlib import Path
import os
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
sdk = root / 'SDK/17.1.0_ddde560'
driver = (sdk / 'modules/nrfx/drivers/src/nrfx_spim.c').read_text(encoding='utf-8')
hal = (root / 'EPD/hal/EPD_driver.c').read_text(encoding='utf-8')
assert '#define EPD_SPIM_POLL_LIMIT 65536U' in (sdk / 'sdk_config.h').read_text(encoding='utf-8')
code = r'''
#include <assert.h>
#include <stdint.h>
#include <stdbool.h>
#include <setjmp.h>
#include <stdio.h>
#define EPD_SPIM_POLL_LIMIT 8U
#define NRFX_CHECK(x) 0
#define NRFX_LOG_INFO(...)
#define NRFX_LOG_WARNING(...)
#define nrfx_is_in_ram(p) true
#define nrf_spim_tx_buffer_set(...)
#define nrf_spim_rx_buffer_set(...)
#define spim_list_enable_handle(...)
#define spim_int_enable(...) (++async_calls)
#define nrf_gpio_pin_set(pin) (++cs_releases)
#define nrf_gpio_pin_clear(pin) (++cs_releases)
#define nrf_spim_disable(p) (++disables)
#define nrf_spim_enable(p) (++enables)
#define NVIC_SystemReset() longjmp(reboot,1)
#define NRF_SUCCESS 0
#define NRFX_SUCCESS NRF_SUCCESS
#define NRFX_ERROR_TIMEOUT 1
#define NRFX_ERROR_INVALID_ADDR 2
#define NRFX_SPIM_PIN_NOT_USED 255
#define NRFX_SPIM_FLAG_HOLD_XFER 1
enum { NRF_SPIM_EVENT_END, NRF_SPIM_EVENT_STOPPED, NRF_SPIM_TASK_START, NRF_SPIM_TASK_STOP };
typedef int NRF_SPIM_Type, nrfx_err_t;
typedef struct { bool handler, transfer_in_progress, ss_active_high; int ss_pin; } spim_control_block_t;
typedef struct { void *p_tx_buffer, *p_rx_buffer; } nrfx_spim_xfer_desc_t;
static NRF_SPIM_Type spi;
static spim_control_block_t cb;
static nrfx_spim_xfer_desc_t desc;
static jmp_buf reboot;
static unsigned cs_releases, disables, enables, async_calls, starts, stops, end_after, stop_after;
static unsigned polls[2];
static bool stop_cleared;
static void nrf_spim_event_clear(int *p,int event) {
    polls[event]=0;
    if (event==NRF_SPIM_EVENT_STOPPED) stop_cleared=true;
}
static void nrf_spim_task_trigger(int *p,int task) {
    if (task==NRF_SPIM_TASK_STOP) { assert(stop_cleared); stop_cleared=false; ++stops; }
    else ++starts;
}
static bool nrf_spim_event_check(int *p,int event) {
    assert(++polls[event] <= EPD_SPIM_POLL_LIMIT);
    return polls[event]==(event ? stop_after : end_after);
}
'''
code += driver[driver.index('static nrfx_err_t epd_spim_wait('):driver.index('nrfx_err_t nrfx_spim_xfer(')].replace(
    '\n#endif\n\nstatic nrfx_err_t spim_xfer(', '\n\nstatic nrfx_err_t spim_xfer(')
code += r'''
#define nrf_drv_spi_transfer(...) spim_xfer(&spi,&cb,&desc,0)
static bool aborted;
static void EPD_RequestBusyAbort(void) { aborted=true; }
'''
code += 'void EPD_PanelBusyErrorSet(void);\n'
code += hal[hal.index('static volatile bool m_panel_spi_failed;'):hal.index('void EPD_SPI_Write(')]
code += hal[hal.index('static volatile bool m_panel_busy_error;'):hal.index('APP_TIMER_DEF(m_busy_poll_timer);')]
code += r'''
int main(void) {
    end_after=8;
    assert(spim_xfer(&spi,&cb,&desc,0)==NRFX_SUCCESS);
    assert(starts==1 && !stops && cs_releases==1);
    end_after=0; stop_after=8;
    assert(spim_xfer(&spi,&cb,&desc,0)==NRFX_ERROR_TIMEOUT);
    assert(stops==1 && cs_releases==2 && disables==1 && enables==1);
    panel_spi_transfer(NULL,0,NULL,0);
    assert(aborted && EPD_PanelBusyError() && starts==3 && cs_releases==3);
    panel_spi_transfer(NULL,0,NULL,0);
    assert(starts==3);
    EPD_PanelBusyErrorClear(); aborted=false; end_after=1;
    panel_spi_transfer(NULL,0,NULL,0);
    assert(!aborted && !EPD_PanelBusyError() && starts==4 && cs_releases==4);
    cb.handler=true; end_after=0;
    assert(spim_xfer(&spi,&cb,&desc,0)==NRFX_SUCCESS && async_calls==1 && !polls[0]);
    cb.handler=false; stop_after=0;
    if (!setjmp(reboot)) {
        spim_xfer(&spi,&cb,&desc,0);
        assert(!"must not release DMA buffers without STOPPED");
    }
    assert(stops==3 && disables==2 && enables==2);
    puts("PASS: SPIM deadline, CS, STOP, recovery, panel latch, IRQ mode and failed STOP reset");
}
'''
out = root / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
src = out / 'spim_timeout.c'
src.write_text(code, encoding='utf-8')
exe = out / 'spim_timeout.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) +
               ['-Wall', '-Werror', '-std=c11', str(src), '-o', str(exe)], check=True)
subprocess.run([str(exe)], check=True, timeout=10)
