"""Exercise the SDK's indication handlers across interrupted DFU entry."""
from pathlib import Path
import os
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
sdk = root / 'SDK/17.1.0_ddde560/components/ble/ble_services/ble_dfu'
driver = (sdk / 'ble_dfu.c').read_text(encoding='utf-8')
code = r'''
#include <assert.h>
#include <stdint.h>
#include <stdbool.h>
#define BLE_CONN_HANDLE_INVALID 0xffff
#define NRF_SUCCESS 0
#define BLE_DFU_EVT_BOOTLOADER_ENTER_FAILED 1
typedef struct { uint16_t handle; } ble_gatts_evt_hvc_t;
typedef struct {
    union {
        struct { uint16_t conn_handle; } gap_evt;
        struct {
            uint16_t conn_handle;
            struct { ble_gatts_evt_hvc_t hvc; } params;
        } gatts_evt;
    } evt;
} ble_evt_t;
static int attempts, failures, result;
static int ble_dfu_buttonless_bootloader_start_prepare(void) { attempts++; return result; }
static void failed(int event) { assert(event == BLE_DFU_EVT_BOOTLOADER_ENTER_FAILED); failures++; }
static struct {
    uint16_t conn_handle;
    bool is_waiting_for_reset;
    struct { uint16_t value_handle; } control_point_char;
    void (*evt_handler)(int);
} m_dfu = { BLE_CONN_HANDLE_INVALID, false, {42}, failed };
''' + driver[driver.index('static void on_connect('):driver.index('void ble_dfu_buttonless_on_ble_evt(')] + r'''
int main(void) {
    ble_evt_t link = {.evt.gap_evt = {7}}, other = {.evt.gap_evt = {8}};
    ble_evt_t ack = {.evt.gatts_evt = {7, {{42}}}};
    on_connect(&link);
    m_dfu.is_waiting_for_reset = true;
    on_disconnect(&link);
    on_hvc(&ack);
    on_connect(&link); // The stack may reuse the handle for the next SET_NAME.
    on_hvc(&ack);
    assert(!attempts && !m_dfu.is_waiting_for_reset);
    m_dfu.is_waiting_for_reset = true;
    on_disconnect(&other);
    ack.evt.gatts_evt.conn_handle = 8;
    on_hvc(&ack);
    ack.evt.gatts_evt.conn_handle = 7;
    ack.evt.gatts_evt.params.hvc.handle = 41;
    on_hvc(&ack);
    assert(!attempts && m_dfu.is_waiting_for_reset);
    ack.evt.gatts_evt.params.hvc.handle = 42;
    on_hvc(&ack);
    on_hvc(&ack);
    assert(attempts == 1 && !failures);
    result = 1;
    m_dfu.is_waiting_for_reset = true;
    on_hvc(&ack);
    on_hvc(&ack);
    assert(attempts == 2 && failures == 1);
}
'''
out = root / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
src = out / 'dfu_disconnect.c'
src.write_text(code, encoding='utf-8')
exe = out / 'dfu_disconnect.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) +
               ['-Wall', '-Werror', '-std=c11', str(src), '-o', str(exe)], check=True)
subprocess.run([str(exe)], check=True, timeout=10)
print('PASS: DFU indication disconnect, reused handles and one-shot reset')
