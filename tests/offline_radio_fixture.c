#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include "EPD_config.h"
#include "adv_schedule.h"
#include "epd_features.h"
#include "epd_refresh_policy.h"

#define NRF_SUCCESS 0U
#define NRF_ERROR_INVALID_STATE 8U
#define BLE_CONN_HANDLE_INVALID 65535U
#define BLE_HCI_REMOTE_USER_TERMINATED_CONNECTION 0x13U
#define NRF_LOG_INFO(...) ((void)sizeof(printf(__VA_ARGS__)))
#define NRF_LOG_DEBUG(...) ((void)0)
#define APP_ERROR_CHECK(code) assert((code) == NRF_SUCCESS)
typedef enum { BLE_ADV_EVT_FAST, BLE_ADV_EVT_IDLE } ble_adv_evt_t;

/* Minimal direct-GPIOTE shims: main.c now owns the wakeup-pin PORT event
 * instead of linking the generic nrfx GPIOTE driver. */
#define NRF_GPIO_PIN_NOPULL 0U
#define NRF_GPIO_PIN_NOSENSE 0U
#define NRF_GPIO_PIN_SENSE_HIGH 1U
#define NRF_GPIOTE_EVENTS_PORT 0U
#define NRF_GPIOTE_INT_PORT_MASK 1U
#define WAKEUP_GPIO_IRQ_PRIORITY 6U
typedef unsigned nrf_gpio_pin_sense_t;
typedef unsigned nrf_gpiote_events_t;
enum { GPIOTE_IRQn = 6 };
#define APP_ADV_TIMEOUT_IN_SECONDS 120U
#define WDT_CONFIG_RELOAD_VALUE 60000U
#define TIMER_TICKS(ms) (ms)
#define CLOCK_TIMER_INTERVAL (EPD_IS_LITE ? 10000U : 1000U)
#define m_clock_timer_id 1U
static bool masked, valid, quiet;
static unsigned interval = CLOCK_TIMER_INTERVAL;
#define CRITICAL_REGION_ENTER() do {assert(!masked); masked=true;} while(0)
#define CRITICAL_REGION_EXIT() do {assert(masked && interval); masked=false;} while(0)
static unsigned app_timer_stop(unsigned id) {
    assert(masked && id==1 && interval); interval=0; return 0;
}
static unsigned app_timer_start(unsigned id, unsigned ticks, void *ctx) {
    assert(masked && id==1 && !interval && !ctx); interval=ticks; return 0;
}
#if !EPD_IS_LITE
static bool app_time_valid(void) { return valid; }
#endif
enum { BLE_ADV_MODE_IDLE, BLE_ADV_MODE_FAST };
typedef struct {
    unsigned adv_handle, adv_mode_current;
    unsigned interval, timeout;
    void (*evt_handler)(ble_adv_evt_t);
} epd_advertising_t;
static epd_advertising_t m_advertising = {5};
static unsigned stops, uptime, now;
static bool m_dfu_pending, m_boot_discovery;
static epd_ble_settings_t settings;
#if EPD_IS_LITE
static bool m_lite_shutdown_pending, m_lite_adv_restart;
static bool lite_time_valid(void) { return valid; }
static bool lite_broadcast_on_demand(void) { return false; }
static bool lite_broadcast_wakeup_valid(const epd_config_t *cfg) { (void)cfg; return false; }
static unsigned lite_broadcast_interval(void) { return 1600; }
static uint32_t lite_broadcast_policy(void) { return settings.adv_policy; }
static void lite_broadcast_applied(bool demand) { assert(!demand); }
#else
static uint32_t m_applied_policy;
epd_ble_settings_t epd_config_ble_settings(void) { return settings; }
#endif
static unsigned app_uptime_seconds(void) { return uptime; }
static unsigned timestamp(void) { return now; }
static unsigned sd_ble_gap_adv_stop(unsigned handle) { assert(handle==5); ++stops; return 0; }
typedef struct { unsigned handle, len; uint8_t data[2]; } ble_gatts_evt_write_t;
enum { BLE_GAP_EVT_CONNECTED, BLE_GAP_EVT_DISCONNECTED, BLE_GATTS_EVT_WRITE, BLE_GAP_EVT_ADV_SET_TERMINATED };
enum { BLE_GAP_EVT_ADV_SET_TERMINATED_REASON_TIMEOUT=1, BLE_GAP_EVT_ADV_SET_TERMINATED_REASON_LIMIT_REACHED };
typedef struct { unsigned max_conn_interval, slave_latency, conn_sup_timeout; } ble_gap_conn_params_t;
typedef struct {
    struct { unsigned evt_id; } header;
    struct {
        struct {
            unsigned conn_handle;
            struct {
                struct { ble_gap_conn_params_t conn_params; } connected;
                struct { uint8_t reason; } disconnected;
                struct { uint8_t reason; } adv_set_terminated;
            } params;
        } gap_evt;
        struct { struct { ble_gatts_evt_write_t write; } params; } gatts_evt;
    } evt;
} ble_evt_t;
static bool ble_srv_is_notification_enabled(const uint8_t *data) { return data[0] & 1U; }
typedef struct {
    epd_config_t config;
    struct { unsigned value_handle, cccd_handle; } char_handles;
    uint32_t last_refresh_start;
    bool gpio_connection_ref, picture_entry_pending, lite_todo_check_pending;
    bool disconnect_pending, low_battery_screen_active, battery_poll_pending, battery_blink_pending;
    struct { bool pending, processing, scheduled; } display_queue;
} ble_epd_t;
static ble_epd_t m_epd;
static bool retry;
static uint32_t last_poll, todo_next_check;
#define todo_items_load_pending() false
static bool epd_resource_idle(const ble_epd_t *epd) { return quiet; }
static bool epd_display_retry_scheduled(void) { return retry; }
#if EPD_IS_LITE
#define lite_nvm_busy() false
#define lite_broadcast_busy() false
#define lite_time_shutdown_ready(t,u) true
#else
#define epd_config_read_pending() false
#define epd_resources_load_pending() false
#define resource_protocol_entered() false
#define resource_transfer_busy() false
#endif
static unsigned m_conn_handle = BLE_CONN_HANDLE_INVALID;
static bool m_wakeup_armed, ready;
static uint8_t m_wakeup_pin = 0xFFU;
static unsigned starts, disconnects, sleeps, gpio_arm, gpio_disarm;
static unsigned disconnect_error;
static bool sense_armed;
static unsigned epd_advertising_start(void *adv)
{ assert(adv == &m_advertising); m_advertising.adv_mode_current=BLE_ADV_MODE_FAST; starts++; return 0; }
static unsigned sd_ble_gap_disconnect(unsigned handle, unsigned reason)
{ assert(handle == m_conn_handle && reason == 0x13); disconnects++; return disconnect_error; }
static bool epd_resources_ready(void) { return ready; }
static void sleep_mode_enter(void) { sleeps++; }
static void nrf_gpio_cfg_input(unsigned pin, unsigned pull)
{ assert(pin < 32); (void)pull; }
static void nrf_gpio_cfg_sense_set(unsigned pin, nrf_gpio_pin_sense_t sense)
{ assert(pin < 32); sense_armed = (sense != NRF_GPIO_PIN_NOSENSE); }
static void nrf_gpiote_int_enable(unsigned mask)
{ assert(mask == NRF_GPIOTE_INT_PORT_MASK); gpio_arm++; }
static void nrf_gpiote_int_disable(unsigned mask)
{ assert(mask == NRF_GPIOTE_INT_PORT_MASK); gpio_disarm++; }
static void nrf_gpiote_event_clear(nrf_gpiote_events_t event)
{ (void)event; } /* EVENTS_PORT is write-1-to-clear; PIN_CNF sense remains set. */
static bool nrf_gpiote_event_is_set(nrf_gpiote_events_t event)
{ (void)event; return sense_armed; }
static void NVIC_DisableIRQ(unsigned irq) { (void)irq; }
static void NVIC_ClearPendingIRQ(unsigned irq) { (void)irq; }
static void NVIC_SetPriority(unsigned irq, unsigned priority)
{ (void)irq; assert(priority == WAKEUP_GPIO_IRQ_PRIORITY); }
static void NVIC_EnableIRQ(unsigned irq) { (void)irq; }

/* PRODUCTION_HANDLERS */

int main(void)
{
    m_epd.config.display_mode = MODE_CLOCK;
    m_epd.config.wakeup_pin = 7;
    ready = true;
    advertising_start();
    m_conn_handle = 42;
    disconnect_for_run();
    assert(disconnects == 1 && starts == 1 && !m_wakeup_armed && gpio_arm == 0);
    m_conn_handle = BLE_CONN_HANDLE_INVALID;
    disconnect_for_run();
    assert(disconnects == 1);
    m_advertising.evt_handler = on_adv_evt;
    ble_evt_t timeout = {.header.evt_id = BLE_GAP_EVT_ADV_SET_TERMINATED};
    on_ble_evt(&timeout);
    assert(starts == 1 && m_advertising.adv_mode_current == BLE_ADV_MODE_FAST);
    timeout.evt.gap_evt.params.adv_set_terminated.reason = BLE_GAP_EVT_ADV_SET_TERMINATED_REASON_TIMEOUT;
#if !EPD_IS_LITE
    /* Full (product 0) remains discoverable even with a legacy wakeup pin. */
    on_ble_evt(&timeout);
    assert(starts == 2 && sleeps == 0 && !m_wakeup_armed && gpio_arm == 0);
    /* The GPIO helper is retained for other explicit recovery paths. */
    setup_wakeup_pin(7);
    setup_wakeup_pin(7);
    assert(gpio_arm == 1);
    GPIOTE_IRQHandler();
    assert(!m_wakeup_armed && starts == 3 && gpio_disarm == 1 && m_wakeup_pin == 0xFFU);

    m_epd.config.wakeup_pin = 255;
    on_adv_evt(BLE_ADV_EVT_IDLE);
    assert(starts == 4);
    m_conn_handle = 42;
    disconnect_error = NRF_ERROR_INVALID_STATE;
    disconnect_for_run();
    assert(disconnects == 2 && gpio_arm == 1);
    m_conn_handle = BLE_CONN_HANDLE_INVALID;
    on_adv_evt(BLE_ADV_EVT_IDLE);
    assert(starts == 5);
    m_epd.config.wakeup_pin = 7;
    ready = false;
    on_adv_evt(BLE_ADV_EVT_IDLE);
    assert(starts == 6 && !m_wakeup_armed); /* Damaged GUI resources stay repairable. */
    ready = true;
    on_adv_evt(BLE_ADV_EVT_IDLE);
    assert(starts == 7 && !m_wakeup_armed && sleeps == 0 && gpio_arm == 1);
    m_epd.config.display_mode = MODE_PICTURE;
    on_adv_evt(BLE_ADV_EVT_IDLE);
    assert(starts == 8 && sleeps == 0 && !m_wakeup_armed);
#else
    setup_wakeup_pin(7);
    GPIOTE_IRQHandler();
    assert(!m_wakeup_armed && m_lite_adv_restart && starts==1);
    m_lite_adv_restart=false;
    on_ble_evt(&timeout);
    assert(m_lite_adv_restart && m_advertising.adv_mode_current == BLE_ADV_MODE_IDLE);
#endif
    unsigned baseline = starts;
    settings.adv_policy = ADV_OFF;
    m_boot_discovery = true;
    m_epd.char_handles.value_handle = 7;
    m_epd.char_handles.cccd_handle = 8;
    ble_evt_t link = {.header.evt_id = BLE_GAP_EVT_CONNECTED, .evt.gap_evt.conn_handle = 42};
    on_ble_evt(&link);
    assert(m_conn_handle == 42 && m_advertising.adv_mode_current == BLE_ADV_MODE_IDLE);
    boot_discovery_write(&(ble_gatts_evt_write_t){9,2,{1}});
    boot_discovery_write(&(ble_gatts_evt_write_t){8,2,{0}});
    boot_discovery_write(&(ble_gatts_evt_write_t){7,0,{0}});
    uptime=90; advertising_process(); assert(starts==baseline && m_boot_discovery);
    link.header.evt_id = BLE_GAP_EVT_DISCONNECTED;
    on_ble_evt(&link);
    advertising_process(); assert(starts==baseline+1);
    baseline = starts;
    link.header.evt_id = BLE_GAP_EVT_CONNECTED;
    on_ble_evt(&link);
    ble_evt_t write = {.header.evt_id = BLE_GATTS_EVT_WRITE, .evt.gatts_evt.params.write = {8,2,{1}}};
    on_ble_evt(&write);
    assert(!m_boot_discovery);
    link.header.evt_id = BLE_GAP_EVT_DISCONNECTED;
    on_ble_evt(&link);
    advertising_process(); assert(starts==baseline);
    m_boot_discovery = true;
    write.evt.gatts_evt.params.write = (ble_gatts_evt_write_t){7,1,{1}};
    on_ble_evt(&write);
    assert(!m_boot_discovery);
    m_boot_discovery = true;
    advertising_start();
    baseline = starts;
    quiet=true; m_epd.config.display_mode=MODE_CALENDAR;
    uptime=119; advertising_process(); assert(!stops && interval==CLOCK_TIMER_INTERVAL);
    uptime=120; advertising_process(); advertising_process(); assert(stops==1 && starts==baseline);
    settings.adv_policy = ADV_DAILY | (480U << 11) | 495U;
    valid=true;
    now=480*60-1; advertising_process(); assert(starts==baseline);
    now++; advertising_process(); advertising_process(); assert(starts==baseline+1);
    now=495*60; advertising_process(); assert(stops==2);
    settings.adv_policy = ADV_DAILY | (1380U << 11) | 60U;
    now=23*3600; m_dfu_pending=true; advertising_process(); assert(starts==baseline+1);
    m_dfu_pending=false; advertising_process(); assert(starts==baseline+2);
    now=86400; advertising_process(); assert(stops==2);
    now+=3600; advertising_process(); assert(stops==3);
    valid=false; quiet=true; now=0; advertising_process();
    assert(starts==baseline+2 && interval==30000);
    quiet=false; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    quiet=true; valid=true; now=23*3600-8; advertising_process();
    assert(interval==8000 && starts==baseline+2);
    now+=8; advertising_process(); assert(interval==30000 && starts==baseline+3);
    m_epd.display_queue.pending=true; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    m_epd.display_queue.pending=false;
    m_epd.low_battery_screen_active=true; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    m_epd.low_battery_screen_active=false;
    retry=true; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    retry=false;
    m_epd.config.display_mode=MODE_PICTURE;
    last_poll=uptime; advertising_process(); assert(interval==30000);
    last_poll=uptime-57U; advertising_process(); assert(interval==3000);
    last_poll=uptime-60U; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    m_epd.config.display_mode=MODE_TODO;
    todo_next_check=now+7U; advertising_process(); assert(interval==7000);
    todo_next_check=now+59U; advertising_process(); assert(interval==30000);
    todo_next_check=now; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    for (unsigned mode=MODE_PICTURE; mode<=MODE_TODO; ++mode) {
        m_epd.config.display_mode=mode;
        m_epd.last_refresh_start=now-1;
        advertising_process();
        assert(interval==(mode==MODE_CALENDAR ? 30000 : CLOCK_TIMER_INTERVAL));
        m_epd.last_refresh_start=now;
        advertising_process();
        assert(interval==((mode==MODE_CALENDAR || epd_is_clock_mode(mode)) ? 30000 : CLOCK_TIMER_INTERVAL));
    }
    m_epd.config.display_mode=MODE_CALENDAR;
    m_dfu_pending=true; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    m_dfu_pending=false;
    settings.adv_policy=ADV_OFF; now=86398; advertising_process();
    assert(stops==4 && interval==2000);
    now=86400; advertising_process(); assert(interval==30000);
    m_conn_handle=42; advertising_process(); assert(interval==CLOCK_TIMER_INTERVAL);
    /* Simulate an otherwise idle day. No early opening or extra radio
     * restarts, and at most 30 s between maintenance opportunities. */
    m_conn_handle=BLE_CONN_HANDLE_INVALID;
    settings.adv_policy=ADV_DAILY | (480U << 11) | 490U;
    unsigned wakes=0, radio_seconds=0;
    for (now=0; now<86400U; now+=interval/1000U) {
        advertising_process();
        assert(interval>=1000 && interval<=30000);
        bool broadcasting = m_advertising.adv_mode_current==BLE_ADV_MODE_FAST;
        assert(broadcasting==(now>=480*60 && now<490*60));
        if (broadcasting) radio_seconds+=interval/1000U;
        ++wakes;
    }
    assert(now==86400 && radio_seconds==600 && starts==baseline+4 && stops==5);
    assert(wakes==2880U);
    settings.adv_policy=ADV_OFF;
    for (unsigned i=0; i<2; ++i) {
        m_epd.config.display_mode=i ? MODE_TODO : MODE_PICTURE;
        unsigned ticks=0;
        for (now=0; now<86400; now+=interval/1000U) {
            uptime=now; last_poll=now-now%60; todo_next_check=now+60;
            advertising_process();
            assert(interval==30000);
            ++ticks;
        }
        assert(ticks==2880U);
    }
    m_epd.config.display_mode=MODE_CALENDAR;
    settings.adv_policy=0;
    for (now=0; now<86400U; now+=interval/1000U) {
        advertising_process();
        assert(interval==30000 && starts==baseline+5 && stops==5);
    }
#if EPD_FEATURE_CLOCK_MODES
    /* Simulate returning from a clock draw at every possible second.
     * With advertising active no scheduled wake may skip the next minute. */
    m_epd.config.display_mode=MODE_CLOCK_CALENDAR;
    for (unsigned second=0; second<60; ++second) {
        now=m_epd.last_refresh_start=86400U+second;
        do {
            advertising_process();
            assert(interval>0 && interval<=30000);
            now+=interval/1000U;
        } while (now<86460U);
        assert(now==86460U);
        advertising_process();
        assert(interval==CLOCK_TIMER_INTERVAL);
    }
#endif
    printf("PASS: %s boot recovery, invalid clock, overnight, DFU, %u timer wakes/day with 10 min advertising\n",
           EPD_PROFILE_NAME, wakes);
}
