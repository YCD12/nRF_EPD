"""Exercise the FM25 driver against a simulated SPI chip."""
import os
from pathlib import Path
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
out = root / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <string.h>
#include <stdio.h>
#include "fm25q04b.h"
#include "nrfx_spim.h"
void app_feed_wdt(void) {}
static unsigned inits, releases, writes, sr2, ids, invalid_ids, fill;
static bool locked;
ret_code_t nrfx_spim_init(const nrfx_spim_t *spi, const nrfx_spim_config_t *c,
                                 void *handler, void *context) {
    assert(*spi == 1 && !handler && !context);
    assert(c->ss_pin == 12 && c->miso_pin == 13 && c->sck_pin == 14 && c->mosi_pin == 15);
    assert(!c->ss_active_high && c->irq_priority == 6 && c->frequency == 8000000);
    assert(!c->mode && !c->bit_order && c->orc == 0xff);
    ++inits;
    return NRF_SUCCESS;
}
void nrfx_spim_uninit(const nrfx_spim_t *spi) { ++releases; }
static unsigned calls, delay_us_total, wakes, fault, status;
static bool asleep;
void test_delay_us(uint32_t us) { delay_us_total += us; }
ret_code_t nrfx_spim_xfer(const nrfx_spim_t *spi, const nrfx_spim_xfer_desc_t *d, unsigned flags) {
    const uint8_t *tx = d->p_tx_buffer;
    uint8_t *rx = d->p_rx_buffer;
    size_t n = d->tx_length, len = d->rx_length;
    ++calls;
    if (*tx == fault) return NRF_ERROR_INTERNAL;
    assert(!asleep || *tx == 0xab);
    switch (*tx) {
    case 0x05: assert(len == 2); rx[1] = status; break;
    case 0x35: rx[1] = sr2; break;
    case 0x01: case 0x31:
        assert((status & 2) && n == 2 && !tx[1]);
        ++writes;
        status &= ~2U;
        if (!locked) {
            if (*tx == 1) status = 0;
            else sr2 = 0;
        }
        break;
    case 0x9f:
        memset(rx + 1, fill, 3);
        if (++ids > invalid_ids) rx[3] = 0x13;
        break;
    case 0xb9: assert(n == 1 && !status); asleep = true; break;
    case 0xab: assert(n == 1); asleep = false; ++wakes; break;
    case 0x03: memset(rx + 4, 0x42, len - 4); break;
    case 0x06: status |= 2; break;
    case 0x02: case 0x20: assert(status == 2); status = 0; break;
    case 0x04: status = 0; break;
    default: assert(0);
    }
    return NRF_SUCCESS;
}
'''
test = r'''
int main(void) {
    uint8_t data[300];
    assert(!fm25q04b_sleep() && !calls);
    fault = 0xab;
    assert(fm25q04b_init() == NRF_ERROR_INTERNAL && releases == 1);
    fault = 0x35;
    assert(fm25q04b_init() == NRF_ERROR_INTERNAL && releases == 2 && !writes);
    fault = 0;
    locked = true;
    sr2 = 0x40;
    assert(fm25q04b_init() == NRF_ERROR_INVALID_STATE && writes == 2 && releases == 3);
    locked = false;
    status = 4;
    assert(!fm25q04b_init() && writes == 4 && !status && !sr2);
    assert(!fm25q04b_init() && inits == 4);
    fm25q04b_jedec_id_t id;
    invalid_ids = 2;
    assert(fm25q04b_probe(&id) == NRF_ERROR_NOT_FOUND && ids == 2 && !id.capacity);
    fill = 0xff;
    invalid_ids = 3;
    assert(!fm25q04b_probe(&id) && ids == 4 && id.capacity == 0x13);
    fill = 0x13;
    assert(!fm25q04b_probe(NULL) && ids == 5);
    calls = wakes = delay_us_total = 0;
    status = 1;
    assert(fm25q04b_sleep() == NRF_ERROR_BUSY && calls == 1 && !delay_us_total);
    status = 0;
    fault = 0x05;
    assert(fm25q04b_sleep() == NRF_ERROR_INTERNAL && !asleep);
    fault = 0xb9;
    assert(fm25q04b_sleep() == NRF_ERROR_INTERNAL && !asleep);
    fault = 0;
    assert(!fm25q04b_sleep() && asleep && delay_us_total == 5);
    unsigned before = calls;
    assert(!fm25q04b_sleep() && calls == before);
    fault = 0xab;
    assert(fm25q04b_read(0, data, 1) == NRF_ERROR_INTERNAL && asleep);
    fault = 0;
    assert(!fm25q04b_read(0, data, sizeof data) && wakes == 1 && delay_us_total == 55);
    assert(data[0] == 0x42 && data[299] == 0x42);
    assert(!fm25q04b_sleep() && asleep);
    assert(!fm25q04b_write(0, data, sizeof data) && wakes == 2);
    assert(!fm25q04b_sleep() && asleep);
    assert(!fm25q04b_erase_sector(0) && wakes == 3);
    puts("PASS: FM25 init, protection, probe, busy, SPI faults, repeated sleep, read/program/erase wake");
}
'''
source = out / 'flash_sleep.c'
source.write_text(fixture + test, encoding='utf-8')
exe = out / 'test_flash_sleep.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) +
               ['-Wall', '-Werror', '-std=c11', '-Itests/spi_stubs', '-I.', '-IEPD/hal',
                '-ISDK/17.1.0_ddde560/components/libraries/util',
                '-ISDK/17.1.0_ddde560/components/softdevice/s112/headers',
                'EPD/hal/fm25q04b.c', str(source), '-o', str(exe)], cwd=root, check=True)
subprocess.run([str(exe)], check=True)
