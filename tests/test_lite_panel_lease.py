"""Run production Full and Lite panel ownership handlers against hardware shims.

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
                   for path in ('EPD_service.c', 'epd_service_cmd.c', 'epd_service_control.c',
                                'epd_service_transfer.c'))


def function(name, code=source):
    match = re.search(r'(?:static )?(?:void|bool|uint16_t|uint32_t) ' + name + r'\([^;]+?\{', code)
    assert match, name
    end, depth = match.end(), 1
    while depth:
        depth += (code[end] == '{') - (code[end] == '}')
        end += 1
    return code[match.start():end]


fixture = (ROOT / 'tests/service_lifecycle_fixture.c').read_text(encoding='utf-8')
fixture = fixture[:fixture.index('/* PRODUCTION_HANDLERS */')]
fixture = fixture.replace('800, 480', '8, 1')  # One-byte test plane.
fixture = fixture.replace('bool config_read_pending;', '''bool config_read_pending;
    unsigned lite_annotations_offset;
    bool time_status_pending, time_status_subscribed, annotations_incompatible_pending;''')
fixture = fixture.replace('assert(refs); sleeps++;',
                          '''assert(refs && current->is_refreshing); sleeps++;
    if (inject_sleep_block) {
        inject_sleep_block=false; unsigned before=ram_writes;
        block(0,1,0x0F,true);
        assert(ram_writes==before && last_ack[3]==EPD_BLOCK_STATUS_RESTART);
    }''')
fixture = fixture.replace('static void panel_sleep(', '''static bool inject_sleep_block;
static void block(unsigned,unsigned,unsigned,bool);
static void panel_sleep(''')
fixture = fixture.replace('void (*sleep)(const epd_model_t *);', '''void (*sleep)(const epd_model_t *);
    void (*clear)(const epd_model_t *, bool);
    void (*refresh)(const epd_model_t *);''')
fixture = fixture.replace('static const driver_t driver = {', '''static unsigned refreshes, clears;
static bool fail_refresh;
static void panel_refresh(const epd_model_t *p) { assert(p && refs); ++refreshes; if (fail_refresh) busy_timeout=true; }
static void panel_clear(const epd_model_t *p, bool refresh) {
    assert(p && refs); ++clears; if (refresh) panel_refresh(p);
}
static const driver_t driver = { .clear=panel_clear, .refresh=panel_refresh,''')
fixture += '''
static void lite_broadcast_disconnect(void) {}
static void lite_holiday_disconnected(void) {}
static bool EPD_BusyAbortRequested(void) { return busy_abort; }
static unsigned result_ack;
static void epd_command_ack(ble_epd_t *p, uint8_t *data, uint16_t n, rs_result_t result) {
    (void)p; (void)data; (void)n; result_ack=result;
}
'''
fixture += '\n'.join(function(name) for name in (
    'epd_lite_control_cancel', 'epd_panel_acquire', 'epd_panel_retire', 'on_connect', 'on_disconnect',
    'epd_config_pins_valid', 'epd_config_validate', 'epd_config_apply', 'epd_config_set_pins',
    'cmd_init', 'epd_init_checked', 'resource_notification_send', 'epd_init_process', 'epd_connection_process',
    'epd_ensure_display', 'epd_update_display_mode',
    'epd_prepare_picture_mode',
    'epd_picture_entry_process', 'cmd_reset_transfer', 'epd_bulk_reply_send',
    'crc16_compute', 'send_block_response', 'cmd_write_block', 'cmd_display', 'cmd_sleep'))
fixture += r'''
static ble_epd_t service;
static void reset(void) {
    memset(&service,0,sizeof(service)); current=&service;
    service.conn_handle=1; service.max_data_len=244; service.is_notification_enabled=true;
    service.config = (epd_config_t){.mosi_pin=20,.sclk_pin=19,.cs_pin=6,.dc_pin=5,.rst_pin=4,
        .busy_pin=3,.bs_pin=2,.wakeup_pin=255,.led_pin=18,.en_pin=7,
        .model_id=7,.display_mode=MODE_CALENDAR};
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
    unsigned original_mode=current->config.display_mode;
    block(0,1,0x0F,true);
    assert(init_calls==before && !refs && current->picture_entry_pending);
    assert(last_ack[3]==EPD_BLOCK_STATUS_RESTART);
    uint8_t retry[]={EPD_CMD_RESET_TRANSFER,2};
    cmd_reset_transfer(current,retry,sizeof(retry));
    assert(!busy_abort && current->picture_entry_pending);
    picture_entry_init_expected=true;
    epd_picture_entry_process(current);
    picture_entry_init_expected=false;
    assert(refs==1 && current->gpio_connection_ref && !current->picture_entry_pending);
    assert(current->config.display_mode==original_mode && !current->is_refreshing);
}
int main(void) {
    reset(); ble_evt_t event={.evt={.gap_evt={.conn_handle=1}}};
    on_connect(current,&event); epd_connection_process(current);
    assert(!refs && !init_calls); /* Connecting/reading metadata does not power the panel. */
    block(1,2,0x0F,true); assert(!refs && !current->picture_entry_pending);
    block(0,0,0x0F,true); assert(last_ack[3]==EPD_BLOCK_STATUS_INVALID);
    block(0,1,0x0F,false); assert(last_ack[3]==EPD_BLOCK_STATUS_CRC);
    assert(!refs && !current->picture_entry_pending);
    enter_picture();
    now=31;
    epd_connection_process(current);
    assert(!refs && requests==1 && current->config.display_mode==MODE_CALENDAR);
    reset(); enter_picture();
    uint8_t refresh[]={EPD_CMD_REFRESH,0,7};
    epd_model_t wide = panel;
    wide.width = 16;
    current->epd = &wide;
    uint8_t empty[] = {EPD_CMD_WRITE_BLOCK,0,0,1,0,0x0F,0xff,0xff};
    cmd_write_block(current,empty,sizeof(empty));
    assert(last_ack[3]==EPD_BLOCK_STATUS_INVALID && !ram_writes);
    block(0,1,0x0F,true); /* Short final packet cannot be counted. */
    assert(last_ack[3]==EPD_BLOCK_STATUS_INVALID && !ram_writes);
    block(0,2,0x0F,true);
    cmd_display(current,refresh,sizeof(refresh));
    assert(result_ack==RS_INVALID && !refreshes && current->transfer_ctx.transfer_active);
    block(1,2,0xF0,true);
    assert(last_ack[3]==EPD_BLOCK_STATUS_RESTART);
    block(0,2,0x0F,true);
    block(1,2,0xFF,true);
    block(1,2,0xFF,true); /* Duplicate continuation must not write twice. */
    assert(last_ack[3]==EPD_BLOCK_STATUS_OK && ram_writes==3 && !current->transfer_ctx.remaining);
    cmd_display(current,refresh,sizeof(refresh));
    assert(refreshes==1 && current->battery_poll_pending && current->config.display_mode==MODE_PICTURE);
    reset(); enter_picture();
    unsigned inits=init_calls+driver_init_calls;
    block(0,1,0x0F,true); assert(ram_writes==1 && last_ack[3]==EPD_BLOCK_STATUS_OK);
    uint8_t reset_packet[]={EPD_CMD_RESET_TRANSFER,3};
    cmd_reset_transfer(current,reset_packet,sizeof(reset_packet));
    assert(refs==1 && current->epd==&panel && !sleeps);
    block(0,1,0x00,true);
#if EPD_FEATURE_MONO_PANEL
    assert(ram_writes==1 && last_ack[3]==EPD_BLOCK_STATUS_INVALID);
    block(0,1,0x0F,true);
    assert(ram_writes==2 && last_ram_cfg==0x0F);
#else
    assert(ram_writes==2 && last_ram_cfg==0x00);
#endif
    assert(init_calls+driver_init_calls==inits && !sleeps); /* Both planes stay in RAM. */
    assert(current->config.display_mode==MODE_CALENDAR);
    cmd_display(current,refresh,sizeof(refresh));
    assert(current->config.display_mode==MODE_PICTURE);
    assert(result_ack==RS_OK && refreshes==1 && sleeps==1 && !refs && !current->epd);
    epd_connection_process(current); assert(!refs); /* A live link cannot reopen it. */
    enter_picture(); /* A second upload on the same connection starts afresh. */
    uint8_t clear[]={EPD_CMD_CLEAR,0,9};
    cmd_display(current,clear,sizeof(clear)); assert(refs==1 && clears==1);
    clear[1]=1; cmd_display(current,clear,sizeof(clear)); assert(!refs && refreshes==2);
    for (unsigned sleep = 0; sleep < 2; ++sleep) {
        reset(); enter_picture();
        clear[1]=0;
        cmd_display(current,clear,sizeof(clear));
        assert(current->transfer_ctx.prepared && !current->transfer_ctx.transfer_active);
        if (sleep) cmd_sleep(current,NULL,0);
        else { now=31; epd_connection_process(current); }
        assert(!refs && !current->epd && current->transfer_ctx.expired);
        cmd_display(current,refresh,sizeof(refresh));
        assert(result_ack==RS_INVALID && !refreshes && !refs);
        enter_picture(); block(0,1,0x0F,true);
        fail_refresh=true;
        cmd_display(current,refresh,sizeof(refresh));
        fail_refresh=false;
        assert(result_ack==RS_IO && current->transfer_ctx.expired);
        cmd_display(current,refresh,sizeof(refresh));
        assert(result_ack==RS_INVALID && refreshes==1);
        enter_picture(); block(0,1,0x0F,true);
        cmd_display(current,refresh,sizeof(refresh));
        assert(result_ack==RS_OK && refreshes==2);
    }
    reset(); enter_picture();
    fail_ram_write=true;
    block(0,1,0x0F,true);
    fail_ram_write=false;
    assert(last_ack[3]==EPD_BLOCK_STATUS_RESTART && !current->epd && current->transfer_ctx.expired);
    cmd_display(current,refresh,sizeof(refresh));
    assert(result_ack==RS_INVALID && !refreshes);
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
    reset(); block(0,1,0x0F,true); init_busy_timeout=true;
    picture_entry_init_expected=true; epd_picture_entry_process(current);
    picture_entry_init_expected=false;
    assert(!refs && !current->epd && !current->picture_entry_pending);
    inits=init_calls; epd_picture_entry_process(current); assert(init_calls==inits);
    assert(current->config.display_mode==MODE_CALENDAR); /* Failed init cannot change mode. */
    enter_picture(); block(0,1,0x0F,true); now=30;
    epd_connection_process(current); assert(!refs && !current->epd && requests==1);
    inits=init_calls;
    for (unsigned retry=0; retry<2; ++retry) {
        cmd_display(current,refresh,sizeof(refresh));
        assert(result_ack==RS_INVALID && !refreshes && init_calls==inits);
        assert(!refs && current->config.display_mode==MODE_CALENDAR);
        cmd_sleep(current,NULL,0);
    }
    block(0,1,0x00,true);
    assert(last_ack[3]==EPD_BLOCK_STATUS_INVALID && !refs);
    enter_picture(); block(0,1,0x0F,true);
    cmd_display(current,refresh,sizeof(refresh));
    assert(result_ack==RS_OK && refreshes==1 && current->config.display_mode==MODE_PICTURE);
    reset(); enter_picture(); block(0,1,0x0F,true);
    on_disconnect(current,NULL); assert(refs==1); /* No hardware work in the IRQ. */
    epd_connection_process(current); assert(!refs && !current->epd && requests==1);
    on_connect(current,&event); epd_connection_process(current); assert(!refs);
    enter_picture(); cmd_sleep(current,NULL,0); assert(!refs && !current->epd);
    cmd_sleep(current,NULL,0); assert(!refs); /* Idempotent cleanup. */
    reset(); block(0,1,0x0F,true); entry_init_disconnect=true;
    picture_entry_init_expected=true; epd_picture_entry_process(current);
    picture_entry_init_expected=false;
    assert(current->config.display_mode==MODE_CALENDAR && current->disconnect_pending);
    epd_connection_process(current); assert(!refs && !current->epd);
#if !EPD_FEATURE_MONO_PANEL
    reset(); enter_picture(); current->epd = &wide;
    block(0,2,0x0F,true);
    cmd_reset_transfer(current,reset_packet,sizeof(reset_packet));
    block(0,2,0x00,true);
    block(1,2,0xF0,true);
    cmd_display(current,refresh,sizeof(refresh));
    assert(result_ack==RS_INVALID && !refreshes && current->config.display_mode==MODE_CALENDAR);
    cmd_reset_transfer(current,reset_packet,sizeof(reset_packet));
    block(0,2,0x0F,true);
    block(1,2,0xFF,true);
    cmd_display(current,refresh,sizeof(refresh));
    assert(result_ack==RS_OK && refreshes==1 && current->config.display_mode==MODE_PICTURE);
#endif

    reset(); uint8_t driver_config[] = {EPD_CMD_INIT, 7, 42, 21,19,6,5,4,3,2,7};
    unsigned writes_before = config_writes;
    init_busy_timeout = true;
    cmd_init(current, driver_config, sizeof(driver_config));
    epd_init_process(current);
    assert(last_ack[2]==1 && last_ack[5]==EPD_INIT_ATOMIC_PINS && !refs);
    assert(current->config.mosi_pin==20 && loaded_config.mosi_pin==20 && config_writes==writes_before);

    driver_config[1] = 99;
    cmd_init(current, driver_config, sizeof(driver_config));
    epd_init_process(current);
    assert(last_ack[2]==1 && init_calls==1 && !refs && config_writes==writes_before);
    driver_config[1] = 7;

    entry_init_disconnect = true;
    cmd_init(current, driver_config, sizeof(driver_config));
    epd_init_process(current);
    assert(!current->init_ack_pending && current->disconnect_pending && !refs);
    assert(current->config.mosi_pin==20 && loaded_config.mosi_pin==20 && config_writes==writes_before);
    on_connect(current,&event);
    current->is_notification_enabled = true;
    epd_connection_process(current);

    cmd_init(current, driver_config, sizeof(driver_config));
    epd_init_process(current);
    assert(last_ack[2]==0 && last_ack[5]==EPD_INIT_ATOMIC_PINS);
    assert(current->config.mosi_pin==21 && loaded_config.mosi_pin==21 && config_writes==writes_before+1);

    /* Stream a physical plane, with a second independent session for red. */
    reset(); enter_picture();
    epd_model_t real = panel;
    real.width = EPD_FEATURE_LITE_PERSONAL ? 400 : 800;
    real.height = EPD_FEATURE_LITE_PERSONAL ? 300 : 480;
    current->epd = &real;
    unsigned total = real.width / 8U * real.height / 120U;
    for (unsigned layer=0; layer < (EPD_FEATURE_MONO_PANEL ? 1U : 2U); ++layer) {
        reset_packet[1]++;
        cmd_reset_transfer(current,reset_packet,sizeof(reset_packet));
        uint8_t packet[]={EPD_CMD_WRITE_BLOCK,0,0,total,0x80U|(total>>8),0,0xf5,0xff,0,0};
        uint16_t crc=crc16_compute(packet+6,2);
        packet[8]=crc; packet[9]=crc>>8;
        for (unsigned id=0; id<total; ++id) {
            packet[1]=id; packet[2]=id>>8;
            packet[5]=(id ? 0xf0 : 0) | (layer ? 0 : 0x0f);
            cmd_write_block(current,packet,sizeof(packet));
            assert(last_ack[3]==EPD_BLOCK_STATUS_OK && last_ram_len==120);
        }
        assert(!current->transfer_ctx.remaining && current->config.display_mode==MODE_CALENDAR);
    }
    cmd_display(current,refresh,sizeof(refresh));
    assert(result_ack==RS_OK && refreshes==1 && current->config.display_mode==MODE_PICTURE);
    puts("PASS: panel operation lease, ISR deferral, full-size RLE planes, expiry, failure and reconnect");
}
'''
out = ROOT / '_build/host_tests'
out.mkdir(parents=True, exist_ok=True)
generated = out / 'lite_panel_lease_generated.c'
generated.write_text(fixture, encoding='utf-8')
exe = out / 'test_lite_panel_lease.exe'
ssd_flags = ['-DEPD_PROFILE_SSD1619_420=1']
lite_flags = ['-DEPD_PROFILE_LITE=1']
for panel_flags in (['-DEPD_PROFILE_FULL=1'], lite_flags, lite_flags + ssd_flags,
                    lite_flags + ssd_flags + ['-DEPD_PROFILE_SSD1619_420_BW=1']):
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + panel_flags + [
        '-Wall', '-Werror', '-Wno-unused-function', '-Wno-unused-variable', '-std=c11',
        '-Itests/font_transfer_stubs', '-I.', '-IEPD/hal',
        '-IEPD/driver', '-IEPD/board', '-IEPD/storage', '-IEPD/app', '-IEPD/service',
        '-IGUI', str(generated), 'EPD/service/epd_rle.c', '-o', str(exe)], cwd=ROOT, check=True)
    subprocess.run([str(exe)], check=True)

hal = (ROOT / 'EPD/hal/EPD_driver.c').read_text(encoding='utf-8')
parking = r'''
#include <assert.h>
#include <stdint.h>
#include <stddef.h>
#include <string.h>
#include <stdio.h>
#include "epd_features.h"
#include "EPD_config.h"
enum { DEFAULT, OUTPUT, LOW=0, HIGH=1 };
static unsigned modes[32], levels[32], writes, uninits, en_releases;
static unsigned m_driver_refs, spi;
/* RGB STATE */
static uint32_t seconds;
static uint32_t app_uptime_seconds(void) { return seconds; }
static struct { uint32_t OUTSET, OUTCLR; } mock_gpio;
#define NRF_P0 (&mock_gpio)
static struct {
    unsigned ENABLE, PRESCALER, COUNTERTOP, DECODER, LOOP, SHORTS, TASKS_SEQSTART[2];
    uint32_t TASKS_STOP, EVENTS_STOPPED;
    struct { unsigned OUT[4]; } PSEL;
    struct { uintptr_t PTR; unsigned CNT, REFRESH; } SEQ[2];
} pwm;
#define NRF_PWM0 (&pwm)
#define PWM_PRESCALER_PRESCALER_DIV_16 4
#define PWM_DECODER_LOAD_Individual 2
#define PWM_SHORTS_LOOPSDONE_SEQSTART1_Msk 4
static unsigned pwm_wait_us;
static bool stuck;
static void nrf_delay_us(unsigned us) {
    assert(pwm.ENABLE && !pwm.SHORTS && pwm.TASKS_STOP);
    pwm_wait_us += us;
    if (!stuck) pwm.EVENTS_STOPPED = 1;
}
static void pinMode(unsigned pin,unsigned mode) {
    if (pin==7 && mode==DEFAULT) ++en_releases;
    if (pin<32) modes[pin]=mode;
}
static void digitalWrite(unsigned pin,unsigned value) {
    assert(pin<32);levels[pin]=value;++writes;
}
/* PANEL PINS */
static unsigned reset_phase, first_level, start_writes;
static void delay(unsigned ms) {
    assert(ms==10 && reset_phase<3 && writes==start_writes+reset_phase+1);
    assert(levels[4]==(first_level ^ (reset_phase & 1U)));
    ++reset_phase;
}
static void nrf_gpio_cfg_output(unsigned pin) { pinMode(pin, OUTPUT); }
static void nrf_gpio_cfg_default(unsigned pin) { pinMode(pin, DEFAULT); }
#define EPD_LED_OFF() ((void)0)
static void nrf_drv_spi_uninit(unsigned *p) { assert(p==&spi);++uninits; }
/* HAL */
enum { EPD_CMD_SET_LED = 0x94, RS_OK, RS_INVALID };
static int result;
#define epd_command_ack(device, data, len, status) (result = (status))
static int led_command(epd_config_t config, const uint8_t *p_data, unsigned length) {
    struct { epd_config_t config; } device = {config}, *p_epd = &device;
    result = -1;
    switch (p_data[0]) {
    /* LED CASE */
    }
    return result;
}
int main(void) {
    epd_config_t cfg={.mosi_pin=20,.sclk_pin=19,.cs_pin=6,.dc_pin=5,
        .rst_pin=4,.busy_pin=3,.bs_pin=2,.en_pin=7,.led_pin=18};
    EPD_GPIO_Load(&cfg);
    assert(modes[7]==OUTPUT && !levels[7]);
    for (first_level=LOW; first_level<=HIGH; ++first_level) {
        reset_phase=0; start_writes=writes;
        EPD_Reset(first_level,10);
        assert(reset_phase==3 && writes==start_writes+3);
    }
    panel_high(PANEL_DC); assert(levels[5]==HIGH);
    panel_low(PANEL_DC); assert(levels[5]==LOW);
    modes[7]=OUTPUT;levels[7]=1;m_driver_refs=2;unsigned before=writes;
    EPD_GPIO_Uninit();assert(m_driver_refs==1 && !uninits && writes==before && levels[7]);
    EPD_GPIO_Uninit();assert(!m_driver_refs && uninits==1 && !levels[7]);
    assert(modes[7]==OUTPUT && en_releases==0);
    assert(modes[20]==DEFAULT && modes[19]==DEFAULT && modes[6]==DEFAULT);
    EPD_GPIO_Uninit();assert(uninits==1); /* Underflow is forbidden. */
    cfg.en_pin=8;EPD_GPIO_Load(&cfg);
    assert(modes[7]==DEFAULT && en_releases==1 && modes[8]==OUTPUT && !levels[8]);
    cfg.en_pin=255;EPD_GPIO_Load(&cfg);assert(modes[8]==DEFAULT);
    m_driver_refs=1;EPD_GPIO_Uninit();assert(uninits==2); /* Optional EN absent. */
    assert(!EPD_LED_SetRGB(&cfg, 8));
    assert(EPD_LED_SetRGB(&cfg, 5));
    assert(mock_gpio.OUTSET==(2U<<16) && mock_gpio.OUTCLR==(5U<<16));
    m_driver_refs=1;EPD_GPIO_Uninit();
    assert(modes[16]==OUTPUT && modes[17]==OUTPUT && modes[18]==OUTPUT);
    const uint8_t rgb[]={255,128,0};
    assert(EPD_LED_SetPWM(&cfg,rgb,false));
    volatile uint16_t *seq=(volatile uint16_t *)pwm.SEQ[1].PTR;
    assert(pwm.ENABLE && pwm.COUNTERTOP==255 && pwm.SEQ[1].CNT==4);
    assert(pwm.PSEL.OUT[0]==16 && pwm.PSEL.OUT[1]==17 && pwm.PSEL.OUT[2]==18);
    assert(seq[0]==255 && seq[1]==128 && seq[2]==0);
    assert(EPD_LED_SetPWM(&cfg,rgb,true));
    assert(pwm_wait_us==1 && !pwm.EVENTS_STOPPED);
    assert(pwm.SEQ[1].CNT==256 && pwm.TASKS_SEQSTART[1]);
    assert(seq[0]==255 && seq[4*16+1]==32 && seq[4*32]==0 && seq[4*48+1]==32);
    stuck=true;
    assert(EPD_LED_SetRGB(&cfg, 0) && mock_gpio.OUTSET==(7U<<16));
    assert(pwm_wait_us==5001 && !pwm.ENABLE);
    stuck=false;
    assert(!pwm.ENABLE && EPD_LED_SetPWM(&cfg,rgb,true));
    cfg.wakeup_pin=17;
    EPD_GPIO_Load(&cfg);
    assert(!pwm.ENABLE && !EPD_LED_SetPWM(&cfg,rgb,true));
    assert(!EPD_LED_SetRGB(&cfg, 1) && mock_gpio.OUTSET==(7U<<16));
    assert(modes[16]==DEFAULT && modes[17]==DEFAULT && modes[18]==DEFAULT);
    cfg.wakeup_pin=255;
    const uint8_t timed_pwm[]={0x94,9,0x2a,255,128,0,44,1};
    const uint8_t timed_mask[]={0x94,5,0x2a,30,0};
    assert(led_command(cfg,timed_pwm,2)==-1);
    assert(led_command(cfg,timed_pwm,8)==RS_OK && m_light.seconds==300 && seq[1]==128);
    assert(led_command(cfg,timed_pwm,7)==RS_INVALID && m_light.seconds==300);
    assert(led_command(cfg,timed_pwm,6)==RS_OK && !m_light.seconds);
    assert(led_command(cfg,timed_mask,5)==RS_OK && m_light.seconds==30 && !pwm.ENABLE);
    assert(led_command(cfg,timed_mask,4)==RS_INVALID && m_light.seconds==30);
    assert(led_command(cfg,timed_mask,3)==RS_OK && !m_light.seconds);
    seconds=UINT32_MAX-5;
    assert(EPD_LED_Set(&cfg,7,NULL,10) && !pwm.ENABLE);
    seconds+=9; EPD_LED_Process(); assert(m_rgb_manual);
    ++seconds; EPD_LED_Process(); assert(!m_rgb_manual && !pwm.ENABLE);
    assert(EPD_LED_Set(&cfg,0,NULL,0) && !m_rgb_manual);
    assert(modes[16]==DEFAULT && modes[17]==DEFAULT && modes[18]==DEFAULT);
    assert(!EPD_LED_Set(&cfg,10,NULL,0));
    assert(EPD_LED_Set(&cfg,8,(uint8_t[]){1,0,0},0) && seq[0]==1);
    assert(EPD_LED_Set(&cfg,9,(uint8_t[]){0,0,0},300) && !pwm.ENABLE && !m_light.seconds && !m_rgb_manual);
    assert(EPD_LED_Set(&cfg,9,rgb,300) && seq[0]==255 && seq[1]==128);
    seconds+=299; EPD_LED_Process(); assert(pwm.ENABLE && seq[0]==255);
    ++seconds; EPD_LED_Process(); assert(!pwm.ENABLE && !m_rgb_manual);
    assert(EPD_LED_Set(&cfg,5,NULL,0) && !pwm.ENABLE);
    seconds+=600; EPD_LED_Process(); assert(m_rgb_manual && mock_gpio.OUTCLR==(5U<<16));
    assert(EPD_LED_Set(&cfg,0,NULL,0) && !m_rgb_manual);
    puts("PASS: RGB timeout, wraparound and full-range PWM without ADC");
    puts("PASS: EN held off, balanced references, pin reassignment and optional EN");
}
'''
pins = hal[hal.index('enum {\n    PANEL_MOSI'):hal.index('#define SPI_INSTANCE')]
led_start = source.index('case EPD_CMD_SET_LED:')
parking = parking.replace('/* LED CASE */', source[led_start:source.index('case EPD_CMD_SYS_SLEEP:', led_start)])
parking = parking.replace('/* PANEL PINS */', pins)
parking = parking.replace('/* RGB STATE */', hal[hal.index('static bool m_rgb_manual;'):hal.index('static bool epd_wait_event(')])
parking = parking.replace('/* HAL */', '\n'.join(function(name, hal) for name in (
    'epd_wait_event', 'epd_rgb_stop_pwm', 'epd_rgb_pins_available',
    'EPD_LED_SetRGB', 'EPD_LED_SetPWM', 'EPD_LED_ReleaseRGB',
    'EPD_LED_Set', 'EPD_LED_Process',
    'EPD_Reset', 'EPD_GPIO_Load', 'EPD_GPIO_Uninit')))
generated = out / 'lite_panel_parking_generated.c'
generated.write_text(parking, encoding='utf-8')
for profile in ('FULL', 'LITE'):
    exe = out / f'test_panel_parking_{profile.lower()}.exe'
    subprocess.run(shlex.split(os.environ.get('HOST_CC', 'gcc')) + [
        '-Wall', '-Werror', '-std=c11', f'-DEPD_PROFILE_{profile}=1',
        '-IEPD/app', '-IEPD/board', str(generated), '-o', str(exe)], cwd=ROOT, check=True)
    subprocess.run([str(exe)], check=True)
