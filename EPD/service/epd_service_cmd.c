/*!
 * @file epd_service_cmd.c
 * @brief EPD 服务的命令处理、配置校验/应用、命令队列执行
 *
 * 由 EPD/service/EPD_service.c 按职责拆出；跨模块接口声明见
 * epd_service_internal.h。只搬代码，不改行为/协议/时序。
 */

#include "EPD_service.h"
#include "epd_service_internal.h"
#include "epd_board.h"

#include <stdbool.h>
#include <stddef.h>
#include <string.h>
#include "main.h"
#include "nrf_gpio.h"
#include "nrf_log.h"
#include "nrf_pwr_mgmt.h"
#include "epd_clock_refresh.h"
#include "epd_cmd_policy.h"
#include "epd_refresh_policy.h"
#include "calendar_annotations.h"
#include "calendar_annotations_store.h"
#include "resource_transfer.h"
#include "resource_protocol.h"
#include "resource_store.h"
#include "todo_items.h"
#include "fonts.h"
#if EPD_IS_LITE
#include "lite_time.h"
#include "lite_broadcast.h"
#endif

// SET_TIME 频率限制(秒)。同一时间窗口内仅允许一次 SET_TIME 触发屏幕更新(PRD §4.3)。
#define EPD_SET_TIME_RATE_LIMIT_S 10U

/* Mode and week layout form one persisted snapshot and one full redraw. */
static void epd_update_display_mode(ble_epd_t *p_epd, display_mode_t mode, uint8_t week)
{
    if (p_epd->config.display_mode == mode && p_epd->config.week_start == week &&
        !epd_config_read_pending()) return;
    p_epd->config.display_mode = mode;
    p_epd->config.week_start = week;
    p_epd->force_full_refresh = true;
    epd_clock_refresh_invalidate();
    epd_config_write(&p_epd->config);
}

/* A clock can leave the controller in partial mode. A prepared transfer
 * already has a full-refresh controller and its RAM must stay intact. */
bool epd_prepare_picture_mode(ble_epd_t *p_epd)
{
    if (epd_is_clock_mode((display_mode_t)p_epd->config.display_mode) &&
        !p_epd->transfer_ctx.prepared)
        p_epd->epd = NULL;
    return epd_ensure_display(p_epd);
}

/**@brief 解析SET_TIME/SYNC_TIME_SILENT中的时间戳
 *
 * @details 载荷格式:
 * - [1..4]: Unix时间戳(大端序, UTC秒)
 * - [5]:    时区偏移(小时, int8_t, 可选, 默认+8)
 *
 * @param[in] p_data  命令数据
 * @param[in] length  数据长度
 *
 * @return 本地时区修正后的时间戳
 */
static uint32_t epd_parse_time_payload(const uint8_t* p_data, uint16_t length) {
    uint32_t parsed_timestamp = ((uint32_t)p_data[1] << 24) |
                                ((uint32_t)p_data[2] << 16) |
                                ((uint32_t)p_data[3] << 8) |
                                (uint32_t)p_data[4];
    int8_t timezone_hours = (length > 5) ? (int8_t)p_data[5] : 8;
    return parsed_timestamp + (timezone_hours * 60 * 60);
}

static bool epd_config_pins_valid(const epd_config_t *cfg)
{
    /* The wire-format prefix contains pin bytes and the model ID. Validate
     * it in place, keeping optional pins disabled by 0xFF. */
    const uint8_t *pins = (const uint8_t *)cfg;
    uint32_t used = EPD_BOARD_RESERVED_PINS;
    for (unsigned i = 0; i < offsetof(epd_config_t, display_mode); i++) {
        if (i == offsetof(epd_config_t, model_id)) continue;
        if (i >= offsetof(epd_config_t, bs_pin) && pins[i] == 0xFFU) continue;
        if (!nrf_gpio_pin_present_check(pins[i])) return false;
        uint32_t mask = 1UL << pins[i];
        if (used & mask) return false;
        used |= mask;
    }
    return true;
}

/* 0xFF selects the board's default panel; other unknown IDs are invalid. */
bool epd_config_validate(const epd_config_t *cfg)
{
    if (!epd_config_pins_valid(cfg) || !epd_display_mode_valid(cfg->display_mode) ||
        cfg->week_start > 6U ||
        (cfg->model_id != 0xFFU && !epd_model_supported(cfg->model_id))) return false;
    return true;
}

void epd_config_defaults(epd_config_t *cfg)
{
    *cfg = (epd_config_t)EPD_BOARD_DEFAULT_CONFIG;
    cfg->display_mode = EPD_IS_LITE ? MODE_CALENDAR : MODE_CLOCK_CALENDAR;
}

/* Main only. Retire the old hardware before loading new pins; the connection,
 * INIT or GUI worker acquires/rebuilds it on its next turn. Display-only edits
 * keep the GPIO reference and panel instance intact. */
bool epd_config_apply(ble_epd_t *p_epd, epd_config_t *candidate)
{
    if (!epd_config_validate(candidate)) return false;
    if (memcmp(&p_epd->config, candidate, sizeof(*candidate)) == 0) return true;
#if EPD_IS_LITE
    /* wakeup_pin is communication policy, not a panel pin. Keep an in-flight
     * image's GPIO/SRAM when only the recovery input changes. */
    bool hardware_changed = memcmp(&p_epd->config, candidate,
                                   offsetof(epd_config_t, wakeup_pin)) != 0 ||
                            memcmp(&p_epd->config.led_pin, &candidate->led_pin, 2U) != 0;
    if (candidate->wakeup_pin != p_epd->config.wakeup_pin &&
        candidate->wakeup_pin - EPD_BOARD_RGB_FIRST_PIN <= EPD_BOARD_RGB_BLUE_PIN - EPD_BOARD_RGB_FIRST_PIN)
        EPD_LED_ReleaseRGB();
#else
    bool hardware_changed = memcmp(&p_epd->config, candidate,
                                   offsetof(epd_config_t, display_mode)) != 0;
#endif
    if (hardware_changed) epd_panel_retire(p_epd);
    p_epd->config = *candidate;
    if (hardware_changed) EPD_GPIO_Load(&p_epd->config);
    p_epd->force_full_refresh = true;
    epd_clock_refresh_invalidate();
    return true;
}

/* SET_PINS and extended INIT carry the same seven signal pins and optional EN. */
void epd_config_set_pins(epd_config_t *config, const uint8_t *pins, uint8_t count)
{
    memcpy(&config->mosi_pin, pins, EPD_INIT_PINS_MIN);
    if (count == EPD_INIT_PINS_MAX) config->en_pin = pins[EPD_INIT_PINS_MIN];
}

static void cmd_set_pins(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length)
{
    if (length < 8U || p_epd->transfer_ctx.transfer_active) return;
    epd_config_t candidate = p_epd->config;
    epd_config_set_pins(&candidate, p_data + 1, length > 8U ? 8U : 7U);
    if (!epd_config_apply(p_epd, &candidate)) return;
    epd_config_write(&p_epd->config);
}

static void cmd_init(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 初始化驱动，回 MTU/时间/电压 */
{
    if (p_epd->init_pending || p_epd->init_ack_pending) return;
    p_epd->init_model = length > 1U ? p_data[1] : p_epd->config.model_id;
    p_epd->init_token = length > 2U ? p_data[2] : 0U;
    p_epd->init_pin_count = length <= 3U ? 0U : 1U;
    if (length == 3U + EPD_INIT_PINS_MIN || length == 3U + EPD_INIT_PINS_MAX) {
        p_epd->init_pin_count = (uint8_t)(length - 3U);
        memcpy(p_epd->init_pins, p_data + 3, p_epd->init_pin_count);
    }
    p_epd->init_prior_commands = p_epd->cmd_queue.count;
    p_epd->init_pending = true;
}

static void cmd_display(ble_epd_t *p_epd, uint8_t *data, uint16_t length)
{
    uint32_t generation = p_epd->connection_generation;
    rs_result_t result = RS_OK;
    if (length > 3U) {
        epd_command_ack(p_epd, data, length, RS_INVALID);
        return;
    }
    bool clear = data[0] == EPD_CMD_CLEAR;
    bool visible = !clear || length == 1U || data[1];
    image_transfer_ctx_t *rx = &p_epd->transfer_ctx;
    bool incomplete = rx->transfer_active &&
        (!epd_transfer_status_complete(rx->received_blocks, rx->total_blocks) ||
         rx->incomplete_planes || !p_epd->epd);
    if (!clear && (rx->expired || incomplete)) {
        epd_command_ack(p_epd, data, length, RS_INVALID);
        return;
    }
    EPD_ClearBusyAbort();
    epd_service_busy_error_clear(p_epd);
    if (!epd_prepare_picture_mode(p_epd)) {
        result = RS_IO;
    } else {
        const epd_model_t *panel = p_epd->epd;
        if (clear) panel->drv->clear(panel, visible);
        else panel->drv->refresh(panel);
        if (EPD_BusyAbortRequested() || epd_service_busy_error(p_epd)) result = RS_IO;
    }
#if EPD_IS_LITE
    if (result != RS_OK || visible) epd_panel_retire(p_epd);
    else p_epd->image_last_activity = app_uptime_seconds();
#else
    if (result != RS_OK) p_epd->epd = NULL; /* Retry with a fresh init. */
#endif
    CRITICAL_REGION_ENTER();
    if (generation == p_epd->connection_generation && !p_epd->disconnect_pending) {
        if (result == RS_OK && visible) {
            epd_update_display_mode(p_epd, MODE_PICTURE, p_epd->config.week_start);
            p_epd->battery_poll_pending = true;
        }
        p_epd->picture_entry_pending = false;
        rx->transfer_active = false;
        rx->expired = result != RS_OK;
        rx->incomplete_planes = 0U;
        rx->prepared = result == RS_OK && !visible;
        epd_command_ack(p_epd, data, length, result);
    } else if (visible) {
        /* The old connection cannot commit the mode. Restore its GUI frame. */
        result = RS_IO;
    }
    CRITICAL_REGION_EXIT();
    if (result != RS_OK && p_epd->config.display_mode != MODE_PICTURE) {
        p_epd->force_full_refresh = true;
        epd_display_request(p_epd);
    }
}

static void cmd_sleep(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 面板睡眠 */
{
    (void)p_data; (void)length;
#if EPD_IS_LITE
    epd_panel_retire(p_epd);
#else
    if (p_epd->epd != NULL) {
        p_epd->epd->drv->sleep(p_epd->epd);
        p_epd->epd = NULL;
    }
#endif
    if (p_epd->transfer_ctx.transfer_active && p_epd->config.display_mode != MODE_PICTURE)
        epd_display_request(p_epd);
    bool expired = p_epd->transfer_ctx.expired || p_epd->transfer_ctx.transfer_active ||
                   p_epd->transfer_ctx.prepared;
    memset(&p_epd->transfer_ctx, 0, sizeof(p_epd->transfer_ctx));
    p_epd->transfer_ctx.expired = expired;
    p_epd->picture_entry_pending = false;
    p_epd->force_full_refresh = true;
    epd_clock_refresh_invalidate();
}

static void cmd_set_time(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 校时（可带模式），受频率限制 */
{
    epd_set_time_action_t action;
    bool rate_limited;
    bool mode_changed = false;
    uint32_t now;
#if EPD_IS_LITE
    bool needs_sync = !lite_time_valid();
#endif

    if (length < 5) return;

    now = app_uptime_seconds();
    rate_limited = (p_epd->last_set_time_ts != 0 &&
                    (now - p_epd->last_set_time_ts) < EPD_SET_TIME_RATE_LIMIT_S);
    action = epd_set_time_action(rate_limited, length > 6, (length > 6) ? p_data[6] : 0);

    if (rate_limited) {
        NRF_LOG_WARNING("[EPD]: SET_TIME rate-limited (last %u s ago)",
                        now - p_epd->last_set_time_ts);
    }

    if (action.apply_mode && !p_epd->transfer_ctx.transfer_active) {
        display_mode_t prev_mode = (display_mode_t)p_epd->config.display_mode;
        epd_update_display_mode(p_epd, (display_mode_t)action.mode, p_epd->config.week_start);
        if (prev_mode != (display_mode_t)action.mode) {
            mode_changed = true;
        }
    }

    if (action.apply_time) {
        uint32_t ts = epd_parse_time_payload(p_data, length);
        set_timestamp(ts);
        p_epd->last_set_time_ts = now;
#if EPD_IS_LITE
        /* The calendar shows dates, not seconds. The timer still catches a
         * changed/unrendered day and failed frames; force only a mode/SYNC edit. */
        ble_epd_on_timer(p_epd, ts, mode_changed || needs_sync);
#else
        ble_epd_on_timer(p_epd, ts, true);
#endif
    } else if (mode_changed) {
        ble_epd_on_timer(p_epd, timestamp(), true);
    }
}

static void cmd_sync_time_silent(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 只改时间戳，不刷新 */
{
    if (length < 5) return;
#if EPD_IS_LITE
    bool needs_sync = !lite_time_valid();
#elif EPD_FEATURE_TODO
    /* Clear the setup overlay even when the first sync stays on the boot date. */
    bool needs_sync = !app_time_valid() && p_epd->config.display_mode != MODE_PICTURE;
#endif
    uint32_t ts = epd_parse_time_payload(p_data, length);
    set_timestamp(ts);
    NRF_LOG_INFO("[EPD]: Time synced silently\n");
    /* Use the same retryable notification slots as INIT. */
    CRITICAL_REGION_ENTER();
    p_epd->initial_notify |= EPD_NOTIFY_TIME | EPD_NOTIFY_MTU;
    CRITICAL_REGION_EXIT();
#if EPD_IS_LITE
    /* A same-day reconnect must not redraw an already synced calendar. */
    ble_epd_on_timer(p_epd, ts, needs_sync);
#elif EPD_FEATURE_TODO
    if (needs_sync) ble_epd_on_timer(p_epd, ts, true);
#endif
}

static void cmd_set_week_start(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 0=周日，立即写配置 */
{
    if (length < 2U || p_data[1] > 6U || p_epd->transfer_ctx.transfer_active) return;
    display_mode_t mode = (display_mode_t)p_epd->config.display_mode;
    bool changed = p_data[1] != p_epd->config.week_start;
    epd_update_display_mode(p_epd, mode, p_data[1]);
    if (changed && (mode == MODE_CALENDAR || mode == MODE_CLOCK_CALENDAR ||
                    mode == MODE_TODO_CALENDAR))
        ble_epd_on_timer(p_epd, timestamp(), true);
}

static ble_epd_t *s_anno_epd;

/* ble_epd_init()（EPD_service.c）在初始化时登记服务实例；静态量仍归本模块。 */
void epd_annotations_set_service(ble_epd_t *p_epd)
{
    s_anno_epd = p_epd;
}

static void epd_refresh_annotations(ble_epd_t *p_epd)
{
    if (p_epd == NULL || p_epd->config.display_mode == MODE_PICTURE) {
        return;
    }
    p_epd->force_full_refresh = true;
    ble_epd_on_timer(p_epd, timestamp(), true);
}


void annotations_store_applied(void)
{
    epd_refresh_annotations(s_anno_epd);
}

calendar_annotations_tx_result_t annotations_tx_send(void *context,
                                                            uint8_t *data,
                                                            uint16_t length)
{
    uint32_t err = ble_epd_notification_try_send((ble_epd_t *)context, data, length);
    if (err == NRF_SUCCESS) return CALENDAR_ANNO_TX_SENT;
    if (err == NRF_ERROR_RESOURCES) return CALENDAR_ANNO_TX_BLOCKED;
    return CALENDAR_ANNO_TX_FAILED;
}

static void cmd_set_annotations(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length)
{
#if EPD_IS_LITE
    if (length < 2U) return;
    if (p_data[1] == CALENDAR_ANNO_OP_GET) {
        calendar_annotations_tx_start(&p_epd->annotations_tx);
        return;
    }
    if (p_data[1] == CALENDAR_ANNO_OP_CLEAR) {
        static const uint8_t empty[16] = {'A','N','N','O',1,16,0,0};
        p_epd->annotations_incompatible_crc = resource_crc32(0xffffffffU, empty, sizeof(empty)) ^ 0xffffffffU;
        p_epd->annotations_incompatible_pending = true;
        p_epd->lite_annotations_offset = 0U;
        return;
    }
    if (p_data[1] != CALENDAR_ANNO_OP_WRITE || length <= 6U ||
        p_epd->annotations_incompatible_pending) return;
    uint16_t offset = (uint16_t)p_data[2] | ((uint16_t)p_data[3] << 8);
    uint16_t total = (uint16_t)p_data[4] | ((uint16_t)p_data[5] << 8);
    uint16_t size = length - 6U;
    uint32_t now = app_uptime_seconds();
    if ((uint32_t)(now - p_epd->annotations_rx_last_activity) >= 10U)
        p_epd->lite_annotations_offset = 0U;
    if (total < CALENDAR_ANNOTATIONS_HEADER_SIZE || total > CALENDAR_ANNOTATIONS_MAX_BYTES ||
        offset > total || size > total - offset) return;
    if (offset == 0U) {
        p_epd->lite_annotations_offset = 0U;
        p_epd->lite_annotations_total = total;
        p_epd->lite_annotations_crc = 0xffffffffU;
    }
    if (offset != p_epd->lite_annotations_offset || total != p_epd->lite_annotations_total) return;
    p_epd->lite_annotations_crc = resource_crc32(p_epd->lite_annotations_crc, p_data + 6U, size);
    p_epd->lite_annotations_offset += size;
    p_epd->annotations_rx_last_activity = now;
    if (p_epd->lite_annotations_offset == total) {
        p_epd->annotations_incompatible_crc = p_epd->lite_annotations_crc ^ 0xffffffffU;
        p_epd->annotations_incompatible_pending = true;
        p_epd->lite_annotations_offset = 0U;
    }
#else
    calendar_anno_rx_t rx;
    uint16_t offset;
    uint16_t total;

    if (length < 2) return;
    if (p_epd->annotations_rx_abort_requested) return;
    if (p_data[1] == CALENDAR_ANNO_OP_GET) {
        calendar_annotations_tx_start(&p_epd->annotations_tx);
        return;
    }
    if (p_epd->annotations_tx.active) {
        NRF_LOG_WARNING("anno: mutation rejected during readback\n");
        return;
    }
    if (p_data[1] == CALENDAR_ANNO_OP_CLEAR) {
        if (calendar_annotations_store_clear()) {
            epd_refresh_annotations(p_epd);
        }
        return;
    }
    if (p_data[1] != CALENDAR_ANNO_OP_WRITE || length < 6) return;
    offset = (uint16_t)p_data[2] | ((uint16_t)p_data[3] << 8);
    total = (uint16_t)p_data[4] | ((uint16_t)p_data[5] << 8);
    if (offset == 0U && calendar_annotations_store_busy()) {
        NRF_LOG_WARNING("anno: drop write, external store busy\n");
        return;
    }
    rx = calendar_annotations_rx_write(offset, total, &p_data[6], (uint16_t)(length - 6U));
    if (rx == CALENDAR_ANNO_RX_MORE) {
        p_epd->annotations_rx_last_activity = app_uptime_seconds();
    }
    if (rx == CALENDAR_ANNO_RX_DONE) {
        p_epd->annotations_rx_last_activity = 0U;
        calendar_annotations_store_save();
        epd_refresh_annotations(p_epd);
    } else if (rx == CALENDAR_ANNO_RX_RECOVERED) {
        p_epd->annotations_rx_last_activity = 0U;
    }
#endif
}

bool epd_todo_font_valid(void)
{
#if EPD_FEATURE_TODO
    if (todo_items_font_slot() != 3U ||
        GUI_TodoFontMatches(todo_items_font_size(), todo_items_font_key())) return true;
    todo_items_suspend_display();
    return false;
#else
    return true;
#endif
}

static void cmd_set_mode(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 切显示模式并立刻刷新 */
{
    if (length < 2) return;
#if EPD_IS_LITE
    if (!epd_display_mode_valid(p_data[1])) { epd_command_ack(p_epd,p_data,length,RS_INCOMPATIBLE); return; }
#endif
    uint32_t generation = p_epd->connection_generation;
    if (p_epd->transfer_ctx.transfer_active) {
        epd_command_ack(p_epd, p_data, length, RS_BUSY);
        return;
    }
    if (length != EPD_MODE_REQUEST_SIZE ||
        !epd_display_mode_valid(p_data[1]) ||
        p_data[3] > 6U) {
        epd_command_ack(p_epd, p_data, length, RS_INVALID);
        return;
    }
#if EPD_FEATURE_TODO
    /* Mode commands run in main: retry a transient startup read failure before
     * rejecting TODO. Other modes remain usable if this optional package is bad. */
    if (epd_is_todo_mode((display_mode_t)p_data[1]) && !todo_items_ready() && !todo_items_init()) {
        epd_command_ack(p_epd, p_data, length, RS_INVALID);
        return;
    }
    if (epd_is_todo_mode((display_mode_t)p_data[1]) && !epd_todo_font_valid()) {
        epd_command_ack(p_epd, p_data, length, RS_INVALID);
        return;
    }
#endif
    set_timestamp(epd_parse_time_payload(p_data + 3, 6U));
    epd_update_display_mode(p_epd, (display_mode_t)p_data[1], p_data[3]);
    ble_epd_on_timer(p_epd, timestamp(), true);
    if (generation == p_epd->connection_generation && !p_epd->disconnect_pending)
        epd_command_ack(p_epd, p_data, length, RS_OK);
}

static void cmd_set_config(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 配置写入；Lite 按显示变化决定强刷 */
{
    if (length < 2 || p_epd->transfer_ctx.transfer_active) return;
    epd_config_t candidate = p_epd->config;
    memcpy(&candidate, &p_data[1], (length - 1 > EPD_CONFIG_SIZE) ? EPD_CONFIG_SIZE : length - 1);
#if EPD_IS_LITE
    /* Panel/model pins plus LED/EN/mode/week affect visible operation;
     * wakeup and the full-only maintenance interval do not. */
    bool force_refresh = memcmp(&p_epd->config, &candidate,
                                offsetof(epd_config_t, wakeup_pin)) != 0 ||
                         memcmp(&p_epd->config.led_pin, &candidate.led_pin, 4U) != 0;
#endif
    if (!epd_config_apply(p_epd, &candidate)) return;
    epd_config_write(&p_epd->config);

#if EPD_IS_LITE
    /* Normal scheduling still handles changed dates and outstanding retries. */
    ble_epd_on_timer(p_epd, timestamp(), force_refresh);
#else
    // 配置更新后强制全刷并立刻刷新，使模式、周起始日等马上可见。
    p_epd->force_full_refresh = true;
    ble_epd_on_timer(p_epd, timestamp(), true);
#endif
}

static void cmd_sys_sleep(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* MCU 睡眠 */
{
    (void)p_epd; (void)p_data; (void)length;
#if EPD_IS_LITE
    /* User sleep must have a saved, conflict-free recovery pin. Critical
     * battery shutdown calls sleep_mode_enter directly and remains allowed. */
    bool allowed=lite_broadcast_wakeup_valid(&p_epd->config) &&
                 epd_config_is_saved(&p_epd->config);
    if(allowed) {
        nrf_gpio_cfg_input(p_epd->config.wakeup_pin,NRF_GPIO_PIN_NOPULL);
        allowed=!nrf_gpio_pin_read(p_epd->config.wakeup_pin);
    }
    if(!allowed) {
        uint8_t response[]="sleep=invalid";
        (void)ble_epd_string_send(p_epd,response,sizeof(response)-1U);
        return;
    }
#endif
    sleep_mode_enter();
    app_feed_wdt();
}

static void cmd_sys_reset(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* MCU 复位 */
{
    (void)p_epd; (void)p_data; (void)length;
#if EPD_IS_LITE
    nrf_pwr_mgmt_shutdown(NRF_PWR_MGMT_SHUTDOWN_RESET);
#else
    app_request_reset();
#endif
}

static void cmd_cfg_erase(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 擦配置并复位 */
{
    (void)p_data; (void)length;
    epd_config_clear(&p_epd->config);
    /* Reset is deferred until the external tombstone commit is confirmed. */
}

/**@brief 执行单个命令(由队列处理器调用)
 *
 * @details 此函数是所有EPD命令的核心处理函数。
 * 它根据命令ID执行相应的操作,包括:
 * - 引脚配置 (EPD_CMD_SET_PINS)
 * - 初始化 (EPD_CMD_INIT)
 * - 清屏 (EPD_CMD_CLEAR)
 * - 刷新 (EPD_CMD_REFRESH)
 * - 睡眠 (EPD_CMD_SLEEP)
 * - 设置时间 (EPD_CMD_SET_TIME)
 * - 设置模式 (EPD_CMD_SET_MODE)
 * - CRC 分块写入图像 (EPD_CMD_WRITE_BLOCK)
 * - 系统控制 (EPD_CMD_SYS_RESET/SLEEP/CFG_ERASE)
 *
 * @param[in] p_epd  EPD服务结构指针
 * @param[in] p_data  命令数据指针
 * @param[in] length  命令数据长度
 */
void epd_execute_command(ble_epd_t* p_epd, uint8_t* p_data, uint16_t length) {
    if (p_data == NULL || length == 0) return;
    if ((resource_protocol_entered() || resource_transfer_running()) &&
        resource_blocks_display_command(p_data[0])) {
        epd_command_ack(p_epd, p_data, length, RS_BUSY);
        return;
    }


    if (!is_bulk_data_command(p_data[0])) {
        NRF_LOG_DEBUG("[EPD]: Executing command 0x%02x, LEN=%d\n", p_data[0], length);
    }
    if (!is_bulk_data_command(p_data[0])) {
        NRF_LOG_HEXDUMP_DEBUG(p_data, length);
    }

    // 命令执行前喂狗
    app_feed_wdt();

    switch (p_data[0]) {
        case EPD_CMD_SET_PINS:        cmd_set_pins(p_epd, p_data, length);        break;
        case EPD_CMD_INIT:            cmd_init(p_epd, p_data, length);            break;
        case EPD_CMD_CLEAR:
        case EPD_CMD_REFRESH:         cmd_display(p_epd, p_data, length);         break;
        case EPD_CMD_SLEEP:           cmd_sleep(p_epd, p_data, length);           break;
        case EPD_CMD_SET_TIME:        cmd_set_time(p_epd, p_data, length);        break;
        case EPD_CMD_SYNC_TIME_SILENT: cmd_sync_time_silent(p_epd, p_data, length); break;
        case EPD_CMD_SET_WEEK_START:  cmd_set_week_start(p_epd, p_data, length);  break;
        case EPD_CMD_SET_ANNOTATIONS: cmd_set_annotations(p_epd, p_data, length); break;
        case EPD_CMD_SET_MODE:        cmd_set_mode(p_epd, p_data, length);        break;
        case EPD_CMD_WRITE_BLOCK:     cmd_write_block(p_epd, p_data, length);     break;
        case EPD_CMD_QUERY_STATUS:    cmd_query_status(p_epd, p_data, length);    break;
        case EPD_CMD_RESET_TRANSFER:  cmd_reset_transfer(p_epd, p_data, length);  break;
        case EPD_CMD_SET_CONFIG:      cmd_set_config(p_epd, p_data, length);      break;
        case EPD_CMD_SET_LED:
            if (length >= 3U) {
                uint8_t mode = p_data[1];
                unsigned base = mode < 8U ? 3U : 6U;
                bool timed = length == base + 2U;
                bool ok = mode <= 9U && (length == base || timed) &&
                    EPD_LED_Set(&p_epd->config, mode, p_data + 3,
                        timed ? p_data[base] | (p_data[base + 1] << 8) : 0U);
                epd_command_ack(p_epd, p_data, length, ok ? RS_OK : RS_INVALID);
            }
            break;
        case EPD_CMD_SYS_SLEEP:       cmd_sys_sleep(p_epd, p_data, length);       break;
        case EPD_CMD_SYS_RESET:       cmd_sys_reset(p_epd, p_data, length);       break;
        case EPD_CMD_CFG_ERASE:       cmd_cfg_erase(p_epd, p_data, length);       break;
        default: break;
    }

    // 命令执行后喂狗
    app_feed_wdt();
    if (!is_bulk_data_command(p_data[0])) {
        NRF_LOG_DEBUG("[EPD]: Command 0x%02x execution completed\n", p_data[0]);
    }
}

/**@brief 处理队列中的下一个命令(由app_scheduler调度)
 *
 * @details 此函数是命令队列处理的核心:
 * 1. 从队列中弹出一个命令
 * 2. 执行该命令
 * 3. 如果队列还有命令,调度下一次处理
 * 4. 队列为空时标记处理完成
 *
 *
 * @param[in] p_event_data  EPD服务结构指针的指针(复制的数据)
 * @param[in] event_size  事件数据大小
 */
void epd_process_next_command(void* p_event_data, uint16_t event_size) {
    (void)event_size;
    ble_epd_t* p_epd = *((ble_epd_t**)p_event_data);
    epd_cmd_queue_item_t cmd_item;
    bool available = false;
    CRITICAL_REGION_ENTER();
    p_epd->cmd_queue.is_scheduled = false;
    p_epd->cmd_queue.is_processing = (!p_epd->init_pending || p_epd->init_prior_commands != 0U) &&
                                    !p_epd->mode_ack_pending && !p_epd->disconnect_pending &&
                                    (EPD_IS_LITE || p_epd->gpio_connection_ref) &&
                                    p_epd->conn_handle != BLE_CONN_HANDLE_INVALID;
    if (p_epd->cmd_queue.is_processing) {
        available = epd_cmd_queue_pop(&p_epd->cmd_queue, &cmd_item);
        if (available && p_epd->init_pending && p_epd->init_prior_commands != 0U)
            p_epd->init_prior_commands--;
    }
    CRITICAL_REGION_EXIT();
    if (!p_epd->cmd_queue.is_processing) return;
    if (available) {
        epd_execute_command(p_epd, cmd_item.data, cmd_item.length);
        app_feed_wdt();
    }
    CRITICAL_REGION_ENTER();
    p_epd->cmd_queue.is_processing = false;
    CRITICAL_REGION_EXIT();
    epd_service_schedule_cmd(p_epd);
}
