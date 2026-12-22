"""Exercise the production FM25 sleep/wake paths against a simulated SPI chip."""
import os
from pathlib import Path
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
out = root / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
driver = (root / 'EPD/hal/fm25q04b.c').read_text(encoding='utf-8')
header = (root / 'EPD/hal/fm25q04b.h').read_text(encoding='utf-8')


def section(start, end):
    return driver[driver.index(start):driver.index(end, driver.index(start))]


fixture = r'''
#include <assert.h>
#include <stdbool.h>
#include <string.h>
#include <stdio.h>
typedef unsigned ret_code_t;
enum { NRF_SUCCESS, NRF_ERROR_BUSY, NRF_ERROR_NULL, NRF_ERROR_INVALID_STATE,
       NRF_ERROR_INVALID_ADDR, NRF_ERROR_INTERNAL, NRF_ERROR_TIMEOUT,
       NRF_ERROR_INVALID_LENGTH, NRF_ERROR_NOT_FOUND };
#define ASSERT assert
#define NRF_LOG_ERROR(...) ((void)0)
#define app_feed_wdt() ((void)0)
static unsigned calls, delay_us_total, wakes, fault, status;
static bool asleep;
static void nrf_delay_us(unsigned us) { delay_us_total += us; }
static ret_code_t fm25q04b_transfer_raw(const uint8_t *tx, size_t n, uint8_t *rx, size_t len) {
    ++calls;
    if (*tx == fault) return NRF_ERROR_INTERNAL;
    assert(!asleep || *tx == 0xab);
    switch (*tx) {
    case 0x05: assert(len == 2); rx[1] = status; break;
    case 0xb9: assert(n == 1 && !status); asleep = true; break;
    case 0xab: assert(n == 1); asleep = false; ++wakes; break;
    case 0x03: memset(rx + 4, 0x42, len - 4); break;
    case 0x06: status = 2; break;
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
    m_fm25q04b_initialized = true;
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
    puts("PASS: FM25 busy, SPI faults, repeated sleep, read/program/erase wake");
}
'''
source = out / 'flash_sleep.c'
source.write_text(header.replace('#include "sdk_errors.h"', fixture) +
                  section('#define FM25Q04B_SPI_INSTANCE', 'static const nrfx_spim_t') +
                  section('static bool m_fm25q04b_initialized', 'static ret_code_t fm25q04b_transfer_raw') +
                  section('static ret_code_t fm25q04b_transfer(', 'static ret_code_t fm25q04b_write_status') +
                  section('static ret_code_t fm25q04b_page_program(', 'ret_code_t fm25q04b_init(') +
                  driver[driver.index('ret_code_t fm25q04b_wake(void) {'):] + test,
                  encoding='utf-8')
exe = out / 'test_flash_sleep.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) +
               ['-Wall', '-Werror', '-std=c11', str(source), '-o', str(exe)], check=True)
subprocess.run([str(exe)], check=True)
