"""Run production lite panel ownership handlers against hardware shims.

Exercise the main/ISR boundary, two image planes, failure and lease retirement.
The existing lifecycle fixture supplies the same driver/notification shims.
"""
import os
from pathlib import Path
import re
import shlex
import subprocess

ROOT = Path(__file__).resolve().parents[1]
source = '\n'.join((ROOT / ('EPD/service/' + path)).read_text(encoding='utf-8')
                   for path in ('EPD_service.c', 'epd_service_cmd.c',
                                'epd_service_transfer.c'))


def function(name, code=source):
    match = re.search(r'(?:static )?(?:void|bool|uint16_t) ' + name + r'\([^;]+?\{', code)
    assert match, name
    end, depth = match.end(), 1
    while depth:
        depth += (code[end] == '{') - (code[end] == '}')
        end += 1
    return code[match.start():end]


fixture = (ROOT / 'tests/service_lifecycle_fixture.c').read_text(encoding='utf-8')
fixture = fixture[:fixture.index('/* PRODUCTION_HANDLERS */')]
fixture = fixture.replace('bool config_read_pending;', '''bool config_read_pending;
    unsigned connection_last_activity, lite_annotations_offset;
    bool idle_disconnect_requested, connection_was_busy;
    bool time_status_pending, time_status_subscribed, annotations_incompatible_pending;''')
fixture = fixture.replace('assert(refs); sleeps++;',
                          '''assert(refs && current->is_refreshing); sleeps++;
    if (inject_sleep_block) {
        inject_sleep_block=false; unsigned before=ram_writes;
        block(0,1,0x10,true);
        assert(ram_writes==before && last_ack[3]==EPD_BLOCK_STATUS_RESTART);
    }''')
fixture = fixture.replace('static void panel_sleep(', '''static bool inject_sleep_block;
static void block(unsigned,unsigned,unsigned,bool);
static void panel_sleep(''')
fixture = fixture.replace('void (*sleep)(const epd_model_t *);', '''void (*sleep)(const epd_model_t *);
    void (*clear)(const epd_model_t *, bool);
    void (*refresh)(const epd_model_t *);''')
fixture = fixture.replace('static const driver_t driver = {', '''static unsigned refreshes, clears;
static void panel_refresh(const epd_model_t *p) { assert(p && refs); ++refreshes; }
static void panel_clear(const epd_model_t *p, bool refresh) {
    assert(p && refs); ++clears; if (refresh) panel_refresh(p);
}
static const driver_t driver = { .clear=panel_clear, .refresh=panel_refresh,''')
fixture = fixture.replace('if (init_busy_timeout) {', '''if (entry_init_disconnect) {
        entry_init_disconnect=false; on_disconnect(current,NULL);
    }
    if (init_busy_timeout) {''')
fixture += '''
static void lite_broadcast_disconnect(void) {}
static void lite_holiday_disconnected(void) {}
static void epd_send_mtu(ble_epd_t *p) { (void)p; }
static void epd_send_time(ble_epd_t *p) { (void)p; }
static void epd_send_voltage(ble_epd_t *p) { (void)p; }
static bool EPD_BusyAbortRequested(void) { return busy_abort; }
static unsigned result_ack;
static void epd_command_ack(ble_epd_t *p, uint8_t *data, uint16_t n, rs_result_t result) {
    (void)p; (void)data; (void)n; result_ack=result;
}
'''
fixture += '\n'.join(function(name) for name in (
    'epd_lite_control_cancel', 'epd_panel_acquire', 'epd_panel_retire', 'on_connect', 'on_disconnect',
    'cmd_init', 'epd_init_checked', 'epd_init_process', 'epd_connection_process',
    'epd_ensure_display', 'epd_update_display_mode', 'epd_switch_from_clock_mode',
    'epd_prepare_picture_mode', 'epd_commit_picture_mode', 'epd_enter_picture_mode',
    'epd_picture_entry_process', 'cmd_reset_transfer', 'epd_bulk_reply_send',
    'crc16_compute', 'send_block_response', 'cmd_write_block', 'cmd_display', 'cmd_sleep'))
fixture += r'''
static ble_epd_t service;
static void reset(void) {
    memset(&service,0,sizeof(service)); current=&service;
    service.conn_handle=1; service.max_data_len=244; service.is_notification_enabled=true;
    service.config.model_id=7; service.config.display_mode=MODE_CALENDAR;
    refs=init_calls=driver_init_calls=ram_writes=sleeps=requests=now=ack_error=0;
    refreshes=clears=0; busy_timeout=busy_abort=interrupt_init=init_busy_timeout=false;
    entry_init_abort=entry_init_disconnect=false; picture_entry_init_expected=false;
}
static void block(unsigned id, unsigned total, unsigned cfg, bool good_crc) {
    uint8_t packet[]={EPD_CMD_WRITE_BLOCK,id,id>>8,total,total>>8,cfg,0x81,0,0};
    uint16_t crc=crc16_compute(packet+6,1);
    packet[7]=crc; packet[8]=(crc>>8) ^ !good_crc;
    cmd_write_block(current,packet,sizeof(packet));
}
static void enter_picture(void) {
    unsigned before=init_calls;
    block(0,1,0x10,true);
    assert(init_calls==before && !refs && current->picture_entry_pending);
    assert(last_ack[3]==EPD_BLOCK_STATUS_RESTART);
    picture_entry_init_expected=true;
    epd_picture_entry_process(current);
    picture_entry_init_expected=false;
    assert(refs==1 && current->gpio_connection_ref && !current->picture_entry_pending);
    assert(current->config.display_mode==MODE_PICTURE && !current->is_refreshing);
}
int main(void) {
    reset(); ble_evt_t event={.evt={.gap_evt={.conn_handle=1}}};
    on_connect(current,&event); epd_connection_process(current);
    assert(!refs && !init_calls); /* Connecting/reading metadata does not power the panel. */
    block(1,2,0x10,true); assert(!refs && !current->picture_entry_pending);
    block(0,0,0x10,true); assert(last_ack[3]==EPD_BLOCK_STATUS_INVALID);
    block(0,1,0x10,false); assert(last_ack[3]==EPD_BLOCK_STATUS_CRC);
    assert(!refs && !current->picture_entry_pending);
    enter_picture();
    unsigned inits=init_calls+driver_init_calls;
    block(0,1,0x10,true); assert(ram_writes==1 && last_ack[3]==EPD_BLOCK_STATUS_OK);
    uint8_t reset_packet[]={EPD_CMD_RESET_TRANSFER,3};
    cmd_reset_transfer(current,reset_packet,sizeof(reset_packet));
    assert(refs==1 && current->epd==&panel && !sleeps);
    block(0,1,0x13,true); assert(ram_writes==2 && last_ram_cfg==0x13);
    assert(init_calls+driver_init_calls==inits && !sleeps); /* Both planes stay in RAM. */
    uint8_t refresh[]={EPD_CMD_REFRESH,0,7};
    cmd_display(current,refresh,sizeof(refresh));
    assert(result_ack==RS_OK && refreshes==1 && sleeps==1 && !refs && !current->epd);
    epd_connection_process(current); assert(!refs); /* A live link cannot reopen it. */
    enter_picture(); /* A second upload on the same connection starts afresh. */
    uint8_t clear[]={EPD_CMD_CLEAR,0,9};
    cmd_display(current,clear,sizeof(clear)); assert(refs==1 && clears==1);
    clear[1]=1; cmd_display(current,clear,sizeof(clear)); assert(!refs && refreshes==2);
    reset(); uint8_t init[]={EPD_CMD_INIT,7,41};
    cmd_init(current,init,sizeof(init)); assert(!refs && !init_calls);
    ack_error=NRF_ERROR_BUSY; epd_init_process(current);
    assert(refs==1 && current->init_ack_pending && last_ack[1]==41);
    ack_error=0; epd_init_process(current); assert(!current->init_ack_pending);
    now=30; inject_sleep_block=true; epd_connection_process(current);
    assert(!refs && !current->epd && !requests); /* Unused INIT has a finite lease. */
    assert(!inject_sleep_block && !current->is_refreshing); /* ISR yielded throughout sleep. */
    reset(); init_busy_timeout=true; cmd_init(current,init,sizeof(init));
    ack_error=NRF_ERROR_RESOURCES; epd_init_process(current);
    assert(!refs && !current->epd && current->init_ack_pending && last_ack[2]==1);
    ack_error=0; epd_init_process(current); assert(!current->init_ack_pending);
    reset(); block(0,1,0x10,true); init_busy_timeout=true;
    picture_entry_init_expected=true; epd_picture_entry_process(current);
    picture_entry_init_expected=false;
    assert(!refs && !current->epd && !current->picture_entry_pending);
    inits=init_calls; epd_picture_entry_process(current); assert(init_calls==inits);
    assert(current->config.display_mode==MODE_CALENDAR); /* Failed init cannot change mode. */
    enter_picture(); block(0,1,0x10,true); now=30;
    epd_connection_process(current); assert(!refs && !current->epd && !requests);
    reset(); enter_picture(); block(0,1,0x10,true);
    on_disconnect(current,NULL); assert(refs==1); /* No hardware work in the IRQ. */
    epd_connection_process(current); assert(!refs && !current->epd && !requests);
    on_connect(current,&event); epd_connection_process(current); assert(!refs);
    enter_picture(); cmd_sleep(current,NULL,0); assert(!refs && !current->epd);
    cmd_sleep(current,NULL,0); assert(!refs); /* Idempotent cleanup. */
    reset(); block(0,1,0x10,true); entry_init_disconnect=true;
    picture_entry_init_expected=true; epd_picture_entry_process(current);
    picture_entry_init_expected=false;
    assert(current->config.display_mode==MODE_CALENDAR && current->disconnect_pending);
    epd_connection_process(current); assert(!refs && !current->epd);
    puts("PASS: lite operation lease, ISR deferral, two planes, expiry, failure and reconnect");
}
'''
out = ROOT / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
generated = out / 'lite_panel_lease_generated.c'
generated.write_text(fixture, encoding='utf-8')
exe = out / 'test_lite_panel_lease.exe'
subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
    '-Wall', '-Werror', '-Wno-unused-function', '-Wno-unused-variable', '-std=c11',
    '-DEPD_PROFILE_LITE=1', '-Itests/font_transfer_stubs', '-I.', '-IEPD/hal',
    '-IEPD/driver', '-IEPD/board', '-IEPD/storage', '-IEPD/app', '-IEPD/service',
    '-IGUI', str(generated), 'EPD/service/epd_rle.c', '-o', str(exe)], cwd=ROOT, check=True)
subprocess.run([str(exe)], check=True)

hal = (ROOT / 'EPD/hal/EPD_driver.c').read_text(encoding='utf-8')
parking = r'''
#include <assert.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include "epd_features.h"
#include "EPD_config.h"
enum { DEFAULT, OUTPUT, LOW=0 };
static unsigned modes[32], levels[32], writes, uninits;
static unsigned EPD_MOSI_PIN, EPD_SCLK_PIN, EPD_CS_PIN, EPD_DC_PIN, EPD_RST_PIN;
static unsigned EPD_BUSY_PIN, EPD_BS_PIN, EPD_EN_PIN=255, EPD_LED_PIN;
static unsigned m_driver_refs, spi;
static void pinMode(unsigned pin,unsigned mode) { if (pin<32) modes[pin]=mode; }
static void digitalWrite(unsigned pin,unsigned value) {
    assert(pin<32);levels[pin]=value;++writes;
}
#define EPD_LED_OFF() ((void)0)
static void nrf_drv_spi_uninit(unsigned *p) { assert(p==&spi);++uninits; }
/* HAL */
int main(void) {
    epd_config_t cfg={.mosi_pin=20,.sclk_pin=19,.cs_pin=6,.dc_pin=5,
        .rst_pin=4,.busy_pin=3,.bs_pin=2,.en_pin=7,.led_pin=18};
    EPD_GPIO_Load(&cfg);
    assert(modes[7]==(EPD_IS_LITE?OUTPUT:DEFAULT) && !levels[7]);
    modes[7]=OUTPUT;levels[7]=1;m_driver_refs=2;unsigned before=writes;
    EPD_GPIO_Uninit();assert(m_driver_refs==1 && !uninits && writes==before && levels[7]);
    EPD_GPIO_Uninit();assert(!m_driver_refs && uninits==1 && !levels[7]);
    assert(modes[7]==(EPD_IS_LITE?OUTPUT:DEFAULT));
    assert(modes[20]==DEFAULT && modes[19]==DEFAULT && modes[6]==DEFAULT);
    EPD_GPIO_Uninit();assert(uninits==1); /* Underflow is forbidden. */
    cfg.en_pin=8;EPD_GPIO_Load(&cfg);
    assert(modes[7]==DEFAULT && modes[8]==(EPD_IS_LITE?OUTPUT:DEFAULT));
    cfg.en_pin=255;EPD_GPIO_Load(&cfg);assert(modes[8]==DEFAULT);
    m_driver_refs=1;EPD_GPIO_Uninit();assert(uninits==2); /* Optional EN absent. */
    puts("PASS: EN held off, balanced references, pin reassignment and optional EN");
}
'''
parking = parking.replace('/* HAL */', '\n'.join(function(name, hal) for name in (
    'EPD_GPIO_Load', 'EPD_GPIO_Uninit')))
generated = out / 'lite_panel_parking_generated.c'
generated.write_text(parking, encoding='utf-8')
for profile in ('FULL', 'LITE'):
    exe = out / f'test_panel_parking_{profile.lower()}.exe'
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-Wall', '-Werror', '-std=c11', f'-DEPD_PROFILE_{profile}=1',
        '-IEPD/app', '-IEPD/board', str(generated), '-o', str(exe)], cwd=ROOT, check=True)
    subprocess.run([str(exe)], check=True)
