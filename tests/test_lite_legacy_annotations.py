"""Exercise lite legacy mutation rejection through the production A8 pump."""
import os
from pathlib import Path
import subprocess

root = Path(__file__).resolve().parents[1]
out = root / os.environ.get('HOST_TEST_OUT', '_build/lite_annotation_tests')
out.mkdir(parents=True, exist_ok=True)


def function(file, signature):
    source = (root / file).read_text(encoding='utf-8')
    start = source.index(signature)
    end = source.index('{', start) + 1
    depth = 1
    while depth:
        depth += (source[end] == '{') - (source[end] == '}')
        end += 1
    return source[start:end]


fixture = r'''
#include <stdint.h>
#include <stdbool.h>
#include <string.h>
#include <assert.h>
#include <stdio.h>
#define EPD_IS_LITE 1
#define BLE_CONN_HANDLE_INVALID 65535
#define NRF_SUCCESS 0
#define EPD_RSP_RECORD_COMMIT 0xa8
#include "calendar_annotations.h"
#include "resource_store.h"
#include "resource_layout.h"
typedef struct {
    uint16_t conn_handle;
    bool disconnect_pending, is_notification_enabled, record_ack_pending;
    bool annotations_incompatible_pending;
    uint16_t lite_annotations_offset, lite_annotations_total;
    uint32_t lite_annotations_crc, annotations_incompatible_crc, annotations_rx_last_activity;
    unsigned annotations_tx;
    uint8_t record_ack[12];
} ble_epd_t;
static bool blocked, config_pending;
static unsigned sent;
static uint8_t last[12];
static uint32_t app_uptime_seconds(void) { return 1; }
static void calendar_annotations_tx_start(unsigned *tx) { ++*tx; }
static bool epd_config_take_save_result(uint8_t *r,uint32_t *v,uint32_t *c) {
    if (!config_pending) return false;
    config_pending=false;*r=RS_OK;*v=7;*c=42;return true;
}
static bool calendar_annotations_store_take_save_result(uint8_t *r,uint32_t *v,uint32_t *c) {
    (void)r;(void)v;(void)c;return false;
}
static uint32_t ble_epd_notification_try_send(ble_epd_t *p,uint8_t *data,uint16_t n) {
    (void)p;assert(n==12);if(blocked)return 1;
    memcpy(last,data,n);++sent;return NRF_SUCCESS;
}
/* PRODUCTION */
int main(void) {
    ble_epd_t p={0};p.is_notification_enabled=true;
    uint8_t q[]={0x24,CALENDAR_ANNO_OP_GET};
    cmd_set_annotations(&p,q,2);epd_record_ack_process(&p);assert(sent==0 && p.annotations_tx==1);
    uint8_t write[14]={0x24,0,0,0,16,0,1,2,3,4,5,6,7,8};
    cmd_set_annotations(&p,write,sizeof(write));assert(!p.annotations_incompatible_pending);
    write[2]=8;cmd_set_annotations(&p,write,sizeof(write));
    uint32_t expected=resource_crc32(0xffffffffU,write+6,8);
    expected=resource_crc32(expected,write+6,8)^0xffffffffU;
    config_pending=true;
    epd_record_ack_process(&p);assert(sent==1 && last[1]==RS_PART_EPD_CONFIG);
    assert(p.annotations_incompatible_pending);
    blocked=true;epd_record_ack_process(&p);assert(p.record_ack_pending && sent==1);
    blocked=false;epd_record_ack_process(&p);
    assert(sent==2 && last[0]==0xa8 && last[1]==RS_PART_CALENDAR_ANNOTATIONS);
    assert(last[2]==RS_INCOMPATIBLE && resource_get_u32(last+4)==0 && resource_get_u32(last+8)==expected);
    q[1]=CALENDAR_ANNO_OP_CLEAR;cmd_set_annotations(&p,q,2);
    static const uint8_t empty[16]={'A','N','N','O',1,16,0,0};
    assert(p.annotations_incompatible_crc==(resource_crc32(0xffffffffU,empty,16)^0xffffffffU));
    p.disconnect_pending=true;epd_record_ack_process(&p);
    assert(!p.record_ack_pending && !p.annotations_incompatible_pending && sent==2);
    puts("PASS: lite annotation rejection, config ACK priority, retry and disconnect");
}
'''
production = function('EPD/service/epd_service_cmd.c', 'static void cmd_set_annotations(')
production += '\n' + function('EPD/service/epd_service_control.c', 'void epd_record_ack_process(')
production = (function('EPD/storage/resource_store.c', 'uint32_t resource_get_u32(') + '\n' +
              function('EPD/storage/resource_store.c', 'void resource_put_u32(') + '\n' + production)
generated = out / 'legacy_annotations.c'
generated.write_text(fixture.replace('/* PRODUCTION */', production), encoding='utf-8')
binary = out / 'legacy_annotations.exe'
subprocess.run([os.environ.get('HOST_CC', 'gcc'), '-std=c11', '-Wall', '-Werror',
                '-IGUI', '-IEPD/storage', str(generated), 'EPD/storage/resource_crc.c', '-o', str(binary)], check=True)
subprocess.run([str(binary)], check=True)
