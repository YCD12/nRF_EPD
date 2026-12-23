"""Exercise the SDK's indication handlers across interrupted DFU entry."""
from pathlib import Path
import os
import shlex
import subprocess

root = Path(__file__).resolve().parents[1]
sdk = root / 'SDK/17.1.0_ddde560/components/ble/ble_services/ble_dfu'
driver = (sdk / 'ble_dfu.c').read_text(encoding='utf-8')
backend = (sdk / 'ble_dfu_unbonded.c').read_text(encoding='utf-8')
code = r'''
#include <assert.h>
#include <stdint.h>
#include <stdbool.h>
#include <string.h>
#define BLE_CONN_HANDLE_INVALID 0xffff
#define NRF_SUCCESS 0
#define NRF_ERROR_INVALID_STATE 8
#define NRF_ERROR_BUSY 17
#define BLE_DFU_EVT_BOOTLOADER_ENTER_FAILED 1
#define BLE_DFU_EVT_RESPONSE_SEND_ERROR 2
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
static int send_errors;
static void failed(int event) {
    if (event == BLE_DFU_EVT_RESPONSE_SEND_ERROR) { send_errors++; return; }
    assert(event == BLE_DFU_EVT_BOOTLOADER_ENTER_FAILED); failures++;
}
static struct {
    uint16_t conn_handle;
    bool is_waiting_for_reset, is_waiting_for_svci, discard_name_response;
    struct { uint16_t value_handle; } control_point_char;
    void (*evt_handler)(int);
} m_dfu = { .conn_handle=BLE_CONN_HANDLE_INVALID, .control_point_char={42}, .evt_handler=failed };
#define mp_dfu (&m_dfu)
#define NRF_DFU_ADV_NAME_MAX_LENGTH 20
typedef enum { DFU_RSP_SUCCESS=1, DFU_RSP_OP_CODE_NOT_SUPPORTED=2, DFU_RSP_OPERATION_FAILED=4,
               DFU_RSP_ADV_NAME_INVALID=5, DFU_RSP_BUSY=6 } ble_dfu_buttonless_rsp_code_t;
enum { DFU_OP_ENTER_BOOTLOADER=1, DFU_OP_SET_ADV_NAME=2 };
typedef struct { unsigned len; uint8_t data[23]; } ble_gatts_evt_write_t;
static struct { uint8_t len, name[20]; } m_adv_name;
static unsigned sends, writes, last_rsp, send_result;
static int name_result;
static int nrf_dfu_set_adv_name(void *name) {
    assert(name==&m_adv_name);
    if (name_result) return name_result;
    writes++;
    return 0;
}
static bool nrf_dfu_set_adv_name_is_initialized(void) { return true; }
static int nrf_dfu_set_adv_name_on_sys_evt(unsigned event) { return event; }
static int ble_dfu_buttonless_resp_send(unsigned op, unsigned rsp) {
    assert(op==1 || op==2); sends++; last_rsp=rsp; return send_result;
}
''' + driver[driver.index('static void on_connect('):driver.index('void ble_dfu_buttonless_on_ble_evt(')] + (
    backend[backend.rindex('void ble_dfu_buttonless_on_sys_evt('):backend.index('uint32_t ble_dfu_buttonless_char_add(')] +
    backend[backend.index('void ble_dfu_buttonless_on_ctrl_pt_write('):backend.index('uint32_t ble_dfu_buttonless_bootloader_start_prepare(')]
) + r'''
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
    result = 0;
    ble_gatts_evt_write_t enter = {1,{1}}, name = {3,{2,1,'A'}}, bad = {3,{2,2,'B'}};
    ble_dfu_buttonless_on_ctrl_pt_write(&bad);
    assert(!writes && last_rsp==DFU_RSP_ADV_NAME_INVALID);
    name_result=NRF_ERROR_BUSY;
    ble_dfu_buttonless_on_ctrl_pt_write(&name);
    assert(!writes && last_rsp==DFU_RSP_BUSY && !m_dfu.is_waiting_for_svci);
    name_result=0;
    ble_dfu_buttonless_on_ctrl_pt_write(&name);
    assert(writes==1 && m_dfu.is_waiting_for_svci);
    ble_dfu_buttonless_on_sys_evt(NRF_ERROR_INVALID_STATE, NULL);
    on_disconnect(&link);
    on_connect(&link);
    name.data[2]='B';
    ble_dfu_buttonless_on_ctrl_pt_write(&name);
    assert(writes==1 && last_rsp==DFU_RSP_BUSY && m_adv_name.name[0]=='A');
    ble_dfu_buttonless_on_ctrl_pt_write(&enter);
    assert(last_rsp==DFU_RSP_BUSY && !m_dfu.is_waiting_for_reset);
    unsigned before=sends;
    ble_dfu_buttonless_on_sys_evt(NRF_SUCCESS, NULL);
    assert(!m_dfu.is_waiting_for_svci && sends==before);
    ble_dfu_buttonless_on_ctrl_pt_write(&name);
    ble_dfu_buttonless_on_sys_evt(NRF_SUCCESS, NULL);
    assert(sends==before+1 && last_rsp==DFU_RSP_SUCCESS && !m_dfu.is_waiting_for_reset);
    send_result=1;
    ble_dfu_buttonless_on_ctrl_pt_write(&enter);
    on_hvc(&ack);
    assert(send_errors==1 && attempts==2);
    send_result=0;
    ble_dfu_buttonless_on_ctrl_pt_write(&enter);
    before=sends;
    ble_dfu_buttonless_on_ctrl_pt_write(&enter);
    ble_dfu_buttonless_on_ctrl_pt_write(&name);
    assert(sends==before && writes==2 && m_dfu.is_waiting_for_reset);
    on_hvc(&ack);
    on_hvc(&ack);
    assert(attempts==3);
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
