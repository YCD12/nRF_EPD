/* Copyright (c) 2012 Nordic Semiconductor. All Rights Reserved.
 *
 * The information contained herein is property of Nordic Semiconductor ASA.
 * Terms and conditions of usage are described in detail in NORDIC
 * SEMICONDUCTOR STANDARD SOFTWARE LICENSE AGREEMENT.
 *
 * Licensees are granted free, non-transferable use of the information. NO
 * WARRANTY of ANY KIND is provided. This heading must NOT be removed from
 * the file.
 *
 */

/**
 * @file EPD_service.c
 * @brief EPD BLE服务实现文件
 *
 * 本文件实现了墨水屏(EPD)的BLE服务,主要功能包括:
 *
 * ============================================================================
 * 1. 命令队列机制 (Command Queue Mechanism)
 * ============================================================================
 * - 使用环形缓冲区(circular buffer)管理命令队列
 * - 支持最多2个普通命令同时排队 (EPD_CMD_QUEUE_SIZE)
 * - 通过app_scheduler异步顺序执行命令
 * - 紧急命令绕过队列；INIT 只登记请求，由主循环初始化并确认完成
 *
 * 工作流程:
 * (1) BLE写入特性 -> on_write() -> epd_service_on_write()
 * (2) 紧急命令直接执行,普通命令入队
 * (3) 如果队列未在处理,通过app_scheduler启动处理
 * (4) epd_process_next_command()从队列取出一个命令执行
 * (5) 执行完毕后,如果队列还有命令,继续调度下一个
 * (6) 队列为空时标记is_processing=false
 *
 * ============================================================================
 * 2. 刷新策略 (epd_refresh_policy + epd_clock_refresh)
 * ============================================================================
 * 何时刷、全/局刷由 policy 决定；局刷窗口由 clock_layout 几何合同决定。
 *
 * ============================================================================
 * 3. 夜间静默逻辑 (Quiet Hours)
 * ============================================================================
 * 时间范围: 01:00 - 05:59
 * 目的: 减少夜间闪烁和功耗
 * 效果: 跳过整点全刷,仅使用局刷
 * 注意: 首次全刷和强制全刷不受夜间静默影响
 *
 * ============================================================================
 * 4. 显示模式管理
 * ============================================================================
 * - MODE_PICTURE (0): 图片模式,用于显示自定义图片
 * - MODE_CALENDAR (1): 日历模式,每天00:00更新
 * - MODE_CLOCK_CALENDAR (2): 时钟+日历模式,每分钟更新时间区域
 * - MODE_CLOCK (3): 时钟模式,每分钟更新
 *
 * ============================================================================
 * 5. BLE服务管理
 * ============================================================================
 * - 处理连接/断开事件
 * - 处理特性写入(命令接收)
 * - 发送通知给对端
 */

#include "EPD_service.h"
#include "epd_service_internal.h"

#include <stdbool.h>
#include <stddef.h>
#include <string.h>
#include "ble_srv_common.h"
#include "main.h"
#include "nrf_gpio.h"
#include "nrf_log.h"
#include "sdk_macros.h"
#include "epd_battery_policy.h"
#include "epd_clock_refresh.h"
#include "epd_cmd_policy.h"
#include "epd_refresh_policy.h"
#include "calendar_annotations.h"
#include "calendar_annotations_store.h"
#include "resource_transfer.h"
#include "resource_protocol.h"
#include "resource_store.h"
#include "resource_layout.h"
#include "epd_resources.h"
#include "todo_items.h"
#include "ble_hci.h"
#include "epd_ext_protocol.h"
#if EPD_IS_LITE
#include "lite_time.h"
#include "lite_nvm.h"
#include "lite_broadcast.h"
#include "lite_holiday_transfer.h"
#endif
#if EPD_FEATURE_LITE_TODO
#include "lite_personal.h"
#endif

#define LOW_BATTERY_POLL_INTERVAL_S 10  // 低电量模式电压轮询周期(秒)
#define EPD_ANNOTATIONS_RX_TIMEOUT_S 10U
#define EPD_IMAGE_RX_TIMEOUT_S 30U


// ============================================================================
// 命令队列管理函数
// ============================================================================
//
// 命令队列的设计目的:
// 1. EPD操作需要较长时间(如刷新需要几秒),期间可能收到新命令
// 2. BLE可能快速发送多个命令,需要缓冲并顺序执行
// 3. 防止命令并发执行导致EPD驱动冲突
//
// 实现原理:
// - 使用环形缓冲区(circular buffer)
// - head指向下一个要取出的命令
// - tail指向下一个要插入命令的位置
// - count记录当前队列中的命令数量
// - is_processing标志防止重复启动处理流程
//
// ============================================================================

/**@brief 检查命令是否紧急(需要立即执行)
 *
 * @details 紧急命令绕过队列立即执行。INIT 必须与 WRITE_BLOCK 同级，
 * 否则 GATT 写完成不代表屏已初始化。REFRESH 保持排队，避免堵 BLE。
 */
static bool is_urgent_command(uint8_t cmd) {
    return epd_cmd_is_urgent(cmd);
}

/* Recheck at dispatch: a resource session can begin while a command is queued. */
bool epd_command_blocked(ble_epd_t *p_epd, const uint8_t *data, uint16_t length)
{
    if (!resource_protocol_entered() && !resource_transfer_running()) return false;
    uint8_t cmd = data[0];
    if (cmd == EPD_CMD_QUERY_STATUS || cmd == EPD_CMD_SYS_RESET || cmd == EPD_CMD_SYS_SLEEP)
        return false;
    epd_command_ack(p_epd, data, length, RS_BUSY);
    return true;
}


/* 初始化检查与两个生命周期 worker 保留共享函数体，避免 LTO 把错误门控
 * 展开/克隆到多个入口。GCC 9.3.1 生产构建实测节省 128 B；armclang
 * 不支持 noclone，仅限制内联。所有成功门控、失败重试与连接归属检查不变。 */
#if defined(__GNUC__) && !defined(__clang__) && !defined(__CC_ARM)
#define EPD_SERVICE_NOINLINE __attribute__((noinline, noclone))
#elif defined(__GNUC__) && !defined(__CC_ARM)
#define EPD_SERVICE_NOINLINE __attribute__((noinline))
#else
#define EPD_SERVICE_NOINLINE
#endif

#if EPD_IS_LITE
static void epd_lite_control_cancel(void)
{
    /* Retire transport ownership, retaining every accepted Flash operation. */
    lite_broadcast_disconnect();
    lite_holiday_disconnected();
}
#endif

EPD_SERVICE_NOINLINE
void epd_panel_acquire(ble_epd_t *p_epd)
{
    if (!p_epd->gpio_connection_ref) {
        EPD_GPIO_Init();
        p_epd->gpio_connection_ref = true;
    }
    p_epd->image_last_activity = app_uptime_seconds();
}

EPD_SERVICE_NOINLINE
void epd_panel_retire(ble_epd_t *p_epd)
{
    if (!p_epd->gpio_connection_ref) return;
    bool was_refreshing = p_epd->is_refreshing;
    p_epd->is_refreshing = true; /* Sleep may wait; ISR image writes must yield. */
    if (p_epd->epd != NULL) {
        EPD_ClearBusyAbort();
        p_epd->epd->drv->sleep(p_epd->epd);
        p_epd->epd = NULL;
    }
    EPD_GPIO_Uninit();
    p_epd->gpio_connection_ref = false;
    p_epd->is_refreshing = was_refreshing;
}

/* epd_init() 即使在 BUSY 超时或被 RESET_TRANSFER 打断时也会返回模型别名，
 * 但面板并未配置完成。实例若保留，后续“已有实例”分支会跳过重试并允许写图
 * （MODE_PICTURE 休眠后再次传图尤其明显）。统一在这里判失败并使实例失效。
 * 打断路径由 EPD_WaitBusy 返回 false、驱动置 BUSY 错误标志覆盖。 */
EPD_SERVICE_NOINLINE
static bool epd_init_checked(ble_epd_t *p_epd, epd_model_id_t model)
{
    p_epd->epd = epd_init(model);
    if (epd_service_busy_error(p_epd)) {
        p_epd->epd = NULL;
    }
    return p_epd->epd != NULL;
}

/* Image commands acquire their own reference before touching the controller. */
bool epd_ensure_display(ble_epd_t *p_epd)
{
    if (!p_epd->gpio_connection_ref) epd_panel_acquire(p_epd);
    if (p_epd->epd != NULL) {
        return true;
    }
    EPD_GPIO_Ensure();
    return epd_init_checked(p_epd, (epd_model_id_t)p_epd->config.model_id);
}

/* Both controller drivers publish the same latched HAL BUSY error. Keep
 * checking it even when the failed initialization has discarded its model. */
void epd_service_busy_error_clear(ble_epd_t *p_epd)
{
    (void)p_epd;
    EPD_PanelBusyErrorClear();
}

bool epd_service_busy_error(const ble_epd_t *p_epd)
{
    (void)p_epd;
    return EPD_PanelBusyError();
}

/* WRITE_BLOCK 量大，少打 hexdump。 */
bool is_bulk_data_command(uint8_t cmd) {
    return cmd == EPD_CMD_WRITE_BLOCK || cmd == EPD_CMD_SET_ANNOTATIONS;
}

/* 队列调度统一入口。拆分前所有调用点在同一 TU，LTO 只生成一份
 * app_sched_event_put/epd_work_post 克隆；拆分后按调用点克隆会白烧约 200B。
 * noinline 让调度体只在一处生成（Keil/ARMCC 无 __GNUC__，宏为空）。 */
#if defined(__GNUC__) && !defined(__CC_ARM)
#define EPD_SERVICE_SCHED_NOINLINE __attribute__((noinline))
#else
#define EPD_SERVICE_SCHED_NOINLINE
#endif

EPD_SERVICE_SCHED_NOINLINE void epd_service_schedule_cmd(ble_epd_t *p_epd)
{
    epd_cmd_queue_schedule(&p_epd->cmd_queue, p_epd, epd_process_next_command);
}

EPD_SERVICE_SCHED_NOINLINE void epd_service_schedule_display(ble_epd_t *p_epd)
{
    epd_display_queue_schedule(&p_epd->display_queue, p_epd, epd_gui_update);
}


// ============================================================================
// 命令队列管理函数结束
// ============================================================================

/**@brief BLE连接事件处理函数
 *
 * @details 处理BLE连接事件:
 * 1. 保存连接句柄
 * 2. 完整版由主循环闪烁 LED，连接本身不打开屏幕电源
 *
 * @param[in] p_epd  EPD服务结构
 * @param[in] p_ble_evt 从BLE协议栈接收的事件指针
 */
static void on_connect(ble_epd_t* p_epd, ble_evt_t* p_ble_evt) {
    p_epd->conn_handle = p_ble_evt->evt.gap_evt.conn_handle;
    p_epd->max_data_len = BLE_GATT_ATT_MTU_DEFAULT - 3U;
    p_epd->offline.state = EPD_ONLINE;
#if EPD_FEATURE_IDLE_DISCONNECT
    p_epd->connection_last_activity = app_uptime_seconds();
    p_epd->idle_disconnect_requested = false;
    p_epd->connection_was_busy = false;
#endif
#if !EPD_IS_LITE
    p_epd->connect_blink_pending = true;
#endif
}

/**@brief BLE断开事件处理函数
 *
 * @details 处理BLE断开事件:
 * 1. 重置连接句柄
 * 2. 取消连接所属请求，丢弃尚未执行的旧命令
 * 3. 主循环在当前面板操作返回后，清理传图状态、休眠并释放 GPIO
 *
 * @param[in] p_epd  EPD服务结构
 * @param[in] p_ble_evt 从BLE协议栈接收的事件指针
 */
static void on_disconnect(ble_epd_t* p_epd, ble_evt_t* p_ble_evt) {
    UNUSED_PARAMETER(p_ble_evt);
    p_epd->conn_handle = BLE_CONN_HANDLE_INVALID;
    epd_offline_disconnected(&p_epd->offline);
    p_epd->is_notification_enabled = false;
    p_epd->connection_generation++;
    resource_transfer_disconnected();
    p_epd->config_read_pending = false;
    p_epd->initial_notify = 0U;
#if EPD_IS_LITE
    p_epd->time_status_pending = false;
    p_epd->time_status_subscribed = false;
    p_epd->annotations_incompatible_pending = false;
    p_epd->lite_annotations_offset = 0U;
    epd_lite_control_cancel();
#endif
    p_epd->mode_ack_pending = false;
    p_epd->picture_entry_pending = false;
    p_epd->bulk_reply_pending = false;
    p_epd->disconnect_pending = true;
    p_epd->init_pending = false;
    p_epd->init_ack_pending = false;
    CRITICAL_REGION_ENTER();
    p_epd->cmd_queue.head = 0;
    p_epd->cmd_queue.tail = 0;
    p_epd->cmd_queue.count = 0;
    CRITICAL_REGION_EXIT();
    calendar_annotations_tx_cancel(&p_epd->annotations_tx);
    if (calendar_annotations_rx_active()) {
        p_epd->annotations_rx_abort_requested = true;
    }


    /* GPIO, panel sleep and image-session cancellation run in main. */

}

/* A validated block zero authorizes one main-context preparation attempt.
 * Keep the original GUI mode until a successful, connected REFRESH. */
EPD_SERVICE_NOINLINE
static void epd_picture_entry_process(ble_epd_t *p_epd)
{
    if (!p_epd->picture_entry_pending || p_epd->conn_handle == BLE_CONN_HANDLE_INVALID ||
        p_epd->disconnect_pending ||
        p_epd->is_refreshing || p_epd->init_pending || p_epd->init_running ||
        p_epd->init_ack_pending || resource_protocol_entered() || resource_transfer_running()) return;

    p_epd->is_refreshing = true;
    EPD_ClearBusyAbort();
    epd_service_busy_error_clear(p_epd);
    bool ready = epd_prepare_picture_mode(p_epd);
    if (!ready) {
        p_epd->force_full_refresh = true;
        epd_panel_retire(p_epd);
    }
    CRITICAL_REGION_ENTER();
    /* on_disconnect cancels pending before the next connection can write. */
    p_epd->transfer_ctx.prepared = ready && p_epd->picture_entry_pending && !p_epd->disconnect_pending;
    p_epd->picture_entry_pending = false;
    p_epd->is_refreshing = false;
    CRITICAL_REGION_EXIT();
}

/* The sole INIT worker runs in main, after a refresh returns. */
EPD_SERVICE_NOINLINE
static void epd_init_process(ble_epd_t *p_epd)
{
    if (p_epd->disconnect_pending ||
        p_epd->conn_handle == BLE_CONN_HANDLE_INVALID) return;
    if (p_epd->init_pending && p_epd->init_prior_commands == 0U &&
        !p_epd->init_ack_pending && !p_epd->is_refreshing) {
        uint32_t generation;
        bool connected;
        uint8_t model, token, pin_count;
        epd_config_t candidate = p_epd->config;
        CRITICAL_REGION_ENTER();
        generation = p_epd->connection_generation;
        connected = !p_epd->disconnect_pending && p_epd->conn_handle != BLE_CONN_HANDLE_INVALID;
        model = p_epd->init_model;
        token = p_epd->init_token;
        pin_count = p_epd->init_pin_count;
        if (pin_count >= EPD_INIT_PINS_MIN)
            epd_config_set_pins(&candidate, p_epd->init_pins, pin_count);
        p_epd->init_running = true;
        p_epd->init_pending = false;
        p_epd->is_refreshing = true;
        CRITICAL_REGION_EXIT();
        if (!connected) {
            p_epd->init_running = false;
            p_epd->is_refreshing = false;
            return;
        }
        bool init_ok = false;
        bool trial = false;
        bool attempted = false;
        if (!p_epd->transfer_ctx.transfer_active) {
            if (pin_count >= EPD_INIT_PINS_MIN) {
                candidate.model_id = model;
                trial = epd_config_validate(&candidate);
                if (trial) {
                    epd_panel_retire(p_epd);
                    EPD_GPIO_Load(&candidate);
                }
            }
            attempted = trial || (!pin_count && (model == 0xFFU || epd_model_supported(model)));
            if (attempted) {
                EPD_ClearBusyAbort();
                epd_service_busy_error_clear(p_epd);
                epd_panel_acquire(p_epd);
                init_ok = epd_init_checked(p_epd, (epd_model_id_t)model);
            }
        }
        p_epd->force_full_refresh = true;
        epd_clock_refresh_invalidate();
        CRITICAL_REGION_ENTER();
        connected = generation == p_epd->connection_generation;
        if (connected) {
            if (init_ok && (trial || p_epd->epd->id != p_epd->config.model_id)) {
                if (trial) p_epd->config = candidate;
                p_epd->config.model_id = p_epd->epd->id;
                epd_config_write(&p_epd->config);
            }
            p_epd->init_status = (init_ok ? 0U : 1U) | (pin_count ? EPD_INIT_EXTENDED : 0U);
            p_epd->init_ack_token = token;
            p_epd->init_ack_pending = true;
        }
        CRITICAL_REGION_EXIT();
        if (!init_ok || !connected) {
            if (attempted) epd_panel_retire(p_epd);
            if (trial) EPD_GPIO_Load(&p_epd->config);
        }
        p_epd->is_refreshing = false;
        p_epd->init_running = false;
    }
    if (p_epd->init_ack_pending) {
        uint32_t generation = p_epd->connection_generation;
        uint16_t mtu = p_epd->max_data_len;
        uint8_t status = p_epd->init_status;
        uint8_t response[] = {EPD_RSP_INIT, p_epd->init_ack_token, status & 1U,
                             (uint8_t)mtu, (uint8_t)(mtu >> 8), EPD_INIT_ATOMIC_PINS};
        uint32_t err = resource_notification_send(p_epd, generation, response,
            (status & EPD_INIT_EXTENDED) ? sizeof(response) : sizeof(response) - 1U);
        if (err == NRF_ERROR_RESOURCES || err == NRF_ERROR_BUSY) return;
        CRITICAL_REGION_ENTER();
        if (generation == p_epd->connection_generation) {
            p_epd->init_ack_pending = false;
            if (err == NRF_SUCCESS && p_epd->is_notification_enabled)
                p_epd->initial_notify |= EPD_NOTIFY_INIT;
        }
        CRITICAL_REGION_EXIT();
    }
}

/* Retire idle INIT, prepared RAM and interrupted transfers in main only. */
static void epd_connection_process(ble_epd_t *p_epd)
{
    bool disconnect, retire, refresh;
    CRITICAL_REGION_ENTER();
    disconnect = p_epd->disconnect_pending;
    bool transfer = p_epd->transfer_ctx.transfer_active;
    bool preparing = p_epd->picture_entry_pending;
    retire = disconnect ||
        ((transfer || preparing || p_epd->gpio_connection_ref) &&
         (uint32_t)(app_uptime_seconds() - p_epd->image_last_activity) >= EPD_IMAGE_RX_TIMEOUT_S);
    /* A read-only connection does not change panel RAM or the visible screen. */
    refresh = transfer || (!disconnect && preparing);
    if (retire) {
        p_epd->is_refreshing = true; /* Block new image writes until RAM is retired. */
        /* A late REFRESH must not commit panel RAM lost during sleep. */
        bool expired = !disconnect && (transfer || preparing || p_epd->transfer_ctx.prepared || p_epd->transfer_ctx.expired);
        memset(&p_epd->transfer_ctx, 0, sizeof(p_epd->transfer_ctx));
        p_epd->transfer_ctx.expired = expired;
        p_epd->picture_entry_pending = false;
        if (disconnect) p_epd->bulk_reply_pending = false;
    }
    CRITICAL_REGION_EXIT();
    if (retire) {
        if (disconnect) EPD_LED_ReleaseRGB();
        epd_panel_retire(p_epd);
        CRITICAL_REGION_ENTER();
        if (disconnect) p_epd->disconnect_pending = false;
        p_epd->is_refreshing = false;
        CRITICAL_REGION_EXIT();
        if (refresh) {
            EPD_ClearBusyAbort();
            epd_clock_refresh_invalidate();
            p_epd->force_full_refresh = true;
            if (p_epd->config.display_mode != MODE_PICTURE) epd_display_request(p_epd);
        }
    }
#if !EPD_IS_LITE
    if (p_epd->connect_blink_pending) {
        p_epd->connect_blink_pending = false;
        if (p_epd->conn_handle != BLE_CONN_HANDLE_INVALID) EPD_LED_BLINK();
    }
#endif
}

static bool epd_resource_idle(const ble_epd_t *p_epd)
{
    return !p_epd->is_refreshing && !p_epd->init_pending && !p_epd->init_running &&
           !p_epd->init_ack_pending && !p_epd->mode_ack_pending && !p_epd->initial_notify &&
           !p_epd->cmd_queue.count &&
           !p_epd->cmd_queue.is_processing && !p_epd->transfer_ctx.transfer_active &&
           !p_epd->annotations_tx.active &&
           !epd_config_busy() && calendar_annotations_store_maintenance_ready();
}

static uint32_t last_poll;

/* Zero keeps the normal service tick. Never defer pending work or a
 * missed deadline, even when main runs before the next timer callback. */
uint32_t ble_epd_idle_seconds(const ble_epd_t *p_epd, uint32_t now)
{
    display_mode_t mode = p_epd->config.display_mode;
    if (p_epd->gpio_connection_ref || p_epd->picture_entry_pending ||
        p_epd->disconnect_pending || p_epd->low_battery_screen_active ||
        p_epd->battery_poll_pending || p_epd->battery_blink_pending ||
        p_epd->display_queue.pending || p_epd->display_queue.processing ||
        p_epd->display_queue.scheduled || epd_display_retry_scheduled() ||
#if EPD_IS_LITE
        lite_nvm_busy() || lite_broadcast_busy() ||
        !lite_time_shutdown_ready(now, app_uptime_seconds()) ||
#else
        epd_config_read_pending() || epd_resources_load_pending() ||
        resource_protocol_entered() || resource_transfer_busy() ||
#endif
        !epd_resource_idle(p_epd)) return 0;

    uint32_t seconds = 60U - now % 60U;
    uint32_t remaining;
    if (mode == MODE_PICTURE) {
        remaining = last_poll + 60U - app_uptime_seconds();
    } else if (mode == MODE_TODO || epd_is_todo_mode(mode)) {
#if EPD_IS_LITE
        if (p_epd->lite_todo_check_pending) return 0;
#else
        if (todo_items_load_pending()) return 0;
#endif
        remaining = todo_next_check - now;
    } else if (mode == MODE_CALENDAR ||
               (epd_is_clock_mode(mode) && p_epd->last_refresh_start / 60U == now / 60U)) {
        return seconds;
    } else return 0;
    if (remaining > 60U) return 0; /* Already due, or the clock changed. */
    return remaining < seconds ? remaining : seconds;
}

#if EPD_FEATURE_IDLE_DISCONNECT
/* Last-busy + in-flight protection, not a link-supervision timeout. Keep the
 * existing disconnect event as the sole owner of cancellation/GPIO cleanup.
 * The application excludes DFU/shutdown. Serialize the final decision with
 * incoming commands so an accepted request cannot slip between check/call. */
void ble_epd_idle_process(ble_epd_t *p_epd)
{
#if EPD_IS_LITE
    uint16_t timeout = lite_idle_timeout_seconds();
#else
    uint16_t timeout = epd_config_ble_settings().idle_timeout;
    /* Let service discovery finish even at the shortest configured duration. */
    if (timeout == 0U || !p_epd->is_notification_enabled) return;
#endif
    uint32_t now = app_uptime_seconds();
    CRITICAL_REGION_ENTER();
    if (p_epd->conn_handle != BLE_CONN_HANDLE_INVALID &&
        !p_epd->disconnect_pending && !p_epd->idle_disconnect_requested &&
        p_epd->offline.state == EPD_ONLINE) {
        bool busy = !epd_resource_idle(p_epd) || p_epd->cmd_queue.is_scheduled ||
            p_epd->picture_entry_pending ||
            p_epd->bulk_reply_pending || p_epd->record_ack_pending ||
            p_epd->config_read_pending || p_epd->offline.notifications ||
#if EPD_IS_LITE
            p_epd->display_queue.pending || p_epd->display_queue.scheduled ||
            p_epd->display_queue.processing ||
            p_epd->time_status_pending || p_epd->annotations_incompatible_pending ||
            (p_epd->time_status_subscribed &&
             p_epd->time_status_generation != lite_time_generation()) ||
            lite_broadcast_busy() || lite_holiday_transfer_busy() || lite_nvm_busy();
#else
            resource_protocol_entered() || resource_transfer_busy();
#endif
        if (busy || p_epd->connection_was_busy) {
            p_epd->connection_last_activity = now;
            p_epd->connection_was_busy = busy;
        } else if (timeout && (uint32_t)(now - p_epd->connection_last_activity) >= timeout
#if !EPD_IS_LITE
                   /* Periodic clock work defers the disconnect without moving its deadline. */
                   && !p_epd->display_queue.pending && !p_epd->display_queue.scheduled &&
                      !p_epd->display_queue.processing
#endif
                   ) {
            uint32_t result = sd_ble_gap_disconnect(p_epd->conn_handle,
                BLE_HCI_REMOTE_USER_TERMINATED_CONNECTION);
            p_epd->idle_disconnect_requested = result == NRF_SUCCESS ||
                                               result == NRF_ERROR_INVALID_STATE;
            /* An error must not cause a main-loop retry storm/fatal reset. */
            p_epd->connection_last_activity = now;
        }
    }
    CRITICAL_REGION_EXIT();
}
#endif

/* A temporary boot read failure uses defaults only in RAM. Recover the saved
 * configuration when main is idle, unless a newer user setting superseded it. */
static void epd_config_restore(ble_epd_t *p_epd)
{
    if (!epd_config_read_pending() || !epd_resource_idle(p_epd)) return;
    epd_config_t candidate;
    p_epd->is_refreshing = true; /* Exclude IRQ image writes during Flash/GPIO work. */
    if (epd_config_retry_read(&candidate)) {
        if (!epd_config_validate(&candidate)) {
            epd_config_defaults(&candidate);
            epd_config_write(&candidate);
        }
        (void)epd_config_apply(p_epd, &candidate);
        p_epd->force_full_refresh = true;
        epd_display_retry_reset();
        if (p_epd->config.display_mode != MODE_PICTURE)
            epd_display_request(p_epd);
    }
    p_epd->is_refreshing = false;
}

static rs_result_t epd_resource_event(void *context, resource_event_t event, uint16_t changed)
{
#if EPD_IS_LITE
    (void)context;
    (void)event;
    (void)changed;
    return RS_INCOMPATIBLE;
#else
    ble_epd_t *p_epd = context;
    const uint16_t todo_dependencies = (1U << RS_PART_PARTITION_TABLE) |
        (1U << RS_PART_TODO_ITEMS) | (1U << RS_PART_UI_RESOURCES);
    if (event == RESOURCE_ENTER) return epd_resource_idle(p_epd) ? RS_OK : RS_BUSY;
    if (event == RESOURCE_INVALIDATE) {
        epd_resources_invalidate_partitions(changed);
        epd_clock_refresh_invalidate();
        if (changed & todo_dependencies)
            todo_items_suspend_display();
        else
            todo_items_invalidate();
        return RS_OK;
    }
    if (event == RESOURCE_OFFLINE) {
        if (!epd_resource_idle(p_epd)) return RS_BUSY;
        p_epd->offline.state = EPD_OFFLINE_ACK;
        return RS_OK;
    }
    /* A table replacement also changes the record locators. Never keep an old
     * RAM config/annotation view after installing factory or migrated records. */
    if (changed & ((1U << RS_PART_PARTITION_TABLE) | (1U << RS_PART_EPD_CONFIG))) {
        epd_config_t config;
        epd_config_read(&config);
        if (epd_config_read_pending()) return epd_resources_defer_retry();
        if (!epd_config_apply(p_epd, &config)) return RS_INVALID;
    }
    if (changed & ((1U << RS_PART_PARTITION_TABLE) | (1U << RS_PART_CALENDAR_ANNOTATIONS))) {
        calendar_annotations_store_init();
        if (!calendar_annotations_store_valid())
            return calendar_annotations_reload_pending() ? epd_resources_defer_retry() : RS_INVALID;
    }
    if ((changed & todo_dependencies) ||
        (epd_is_todo_mode((display_mode_t)p_epd->config.display_mode) && !todo_items_ready())) {
        /* Revalidate the list and its capacity against the installed layout. */
        if (!todo_items_init()) return todo_items_load_pending() ? epd_resources_defer_retry() : RS_INVALID;
    }
    /* LEAVE already validated unchanged resources; RUN_OFFLINE can reuse them. */
    rs_result_t result = !changed && epd_resources_ready() ? RS_OK : epd_resources_apply();
    if (result == RS_OK && !epd_todo_font_valid()) return RS_INVALID;
    if (result == RS_OK) {
        epd_display_retry_reset();
        p_epd->force_full_refresh = true;
        epd_clock_refresh_invalidate();
        if (p_epd->config.display_mode != MODE_PICTURE) epd_display_request(p_epd);
    }
    /* Direct picture operation does not require installed GUI resources. */
    return !changed && p_epd->config.display_mode == MODE_PICTURE ? RS_OK : result;
#endif
}

bool ble_epd_take_offline_request(ble_epd_t *p_epd)
{
    if (p_epd->offline.state != EPD_OFFLINE_READY || !epd_resource_idle(p_epd)) return false;
    p_epd->offline.state = EPD_OFFLINE_ACTIVE;
    return true;
}

#if EPD_FEATURE_LITE_TODO
bool ble_epd_lite_todo_check_ready(const ble_epd_t *p_epd)
{
    return p_epd->lite_todo_check_pending && !p_epd->is_refreshing &&
        !lite_store_busy() && !lite_holiday_transfer_busy();
}

static void epd_lite_todo_process(ble_epd_t *p_epd)
{
    if (!ble_epd_lite_todo_check_ready(p_epd)) return;
    p_epd->lite_todo_check_pending = false;
    if (p_epd->config.display_mode != MODE_TODO || p_epd->display_queue.pending ||
        p_epd->low_battery_screen_active || p_epd->transfer_ctx.transfer_active ||
        !lite_time_valid() || epd_display_retry_waiting()) return;

    uint32_t now = timestamp();
    if (lite_personal_todo_selection(now, true) != p_epd->lite_todo_rendered)
        epd_display_request(p_epd);
}
#endif

#if !EPD_IS_LITE
static uint8_t epd_resource_execute(const uint8_t *data, uint8_t length, uint8_t *reply)
{
    if (length >= EPD_EXT_HEADER_LEN && data[0] == EPD_CMD_EXT)
        return epd_full_ble_settings_execute(data, length, reply);
    return resource_protocol_execute(data, length, reply);
}
#endif

/* The GNU release check follows the worker call from main without DWARF. */
#if defined(__GNUC__)
__attribute__((noinline))
#endif
void ble_epd_process(ble_epd_t* p_epd) {
    epd_connection_process(p_epd);
    epd_init_process(p_epd);
    epd_picture_entry_process(p_epd);
    epd_battery_process(p_epd);
    EPD_LED_Process();
    resource_protocol_set_data_limit(p_epd->max_data_len);
    resource_transfer_process(p_epd, p_epd->connection_generation,
        p_epd->conn_handle != BLE_CONN_HANDLE_INVALID && !p_epd->disconnect_pending,
        epd_resource_idle(p_epd), app_uptime_seconds(),
#if EPD_IS_LITE
        resource_protocol_execute,
#else
        epd_resource_execute,
#endif
        resource_notification_send);
    if (p_epd->annotations_rx_abort_requested) {
        (void)calendar_annotations_rx_cancel();
        CRITICAL_REGION_ENTER();
        p_epd->annotations_rx_abort_requested = false;
        p_epd->annotations_rx_last_activity = 0U;
        CRITICAL_REGION_EXIT();
    }
    if (!resource_protocol_entered()) {
        epd_config_restore(p_epd);
        epd_config_process();
        calendar_annotations_store_process();
    }
    epd_control_notifications_process(p_epd);
#if EPD_FEATURE_LITE_TODO
    epd_lite_todo_process(p_epd);
#endif
    epd_bulk_reply_process(p_epd);
    epd_record_ack_process(p_epd);
    epd_config_readback_process(p_epd);
    calendar_annotations_tx_process(&p_epd->annotations_tx, p_epd->max_data_len,
                                    annotations_tx_send, p_epd);
    if (epd_config_clear_complete()) NVIC_SystemReset();
    epd_service_schedule_cmd(p_epd);
    epd_service_schedule_display(p_epd);
}

/**@brief 服务写入处理包装函数(将命令入队或执行)
 *
 * @details 此函数是BLE写入的入口点:
 * 1. 紧急命令绕过队列立即执行
 * 2. 普通命令添加到队列
 * 3. 如果队列未在处理,启动队列处理
 *
 *
 * @param[in] p_epd  EPD服务结构指针
 * @param[in] p_data  命令数据指针
 * @param[in] length  命令数据长度
 */
static void epd_service_on_write(ble_epd_t* p_epd, uint8_t* p_data, uint16_t length) {
    if (p_data == NULL || length == 0) return;
#if EPD_IS_LITE
    if (app_shutdown_pending()) return;
#endif
#if EPD_FEATURE_IDLE_DISCONNECT
    p_epd->connection_last_activity = app_uptime_seconds();
#endif
#if EPD_IS_LITE
    if (p_data[0] == EPD_CMD_EXT) {
        /* This stop-and-wait channel requires a notification receiver. */
        if (!p_epd->is_notification_enabled) return;
        /* The four consecutive calendar and personal records share a receiver. */
        if (length >= EPD_EXT_HEADER_LEN && p_data[2] >= EPD_EXT_RECORD_HOLIDAY &&
            p_data[2] <= EPD_EXT_RECORD_CALENDAR) {
            lite_holiday_receive(p_data, length, p_epd->connection_generation);
            return;
        }
        if (length >= 5U && (p_data[2] == EPD_EXT_RECORD_BROADCAST ||
                            p_data[2] == EPD_EXT_RECORD_IDLE_TIMEOUT ||
                            p_data[2] == EPD_EXT_RECORD_CLOCK_TRIM)) {
            lite_broadcast_request(p_data, length, p_epd->connection_generation);
            return;
        }
        if (length == EPD_EXT_HEADER_LEN && p_data[1] == EPD_EXT_OP_GET &&
            p_data[2] == EPD_EXT_RECORD_TIME_STATUS &&
            p_data[3] == EPD_EXT_SCHEMA_V1 && p_data[4] != 0U &&
            !p_epd->time_status_pending) {
            p_epd->time_status_token = p_data[4];
            p_epd->time_status_pending = true;
            p_epd->time_status_subscribed = true;
        }
        return;
    }
#endif
    if (p_epd->offline.state != EPD_ONLINE &&
        !(length >= 3U && p_data[0] == EPD_CMD_RESOURCE && p_data[1] == 8U)) return;
    if (p_data[0] == EPD_CMD_CLOCK_PROBE) {
        if ((length == 2U || (length == 3U && p_data[2] == 1U)) &&
            p_data[1] && p_epd->is_notification_enabled &&
            !(p_epd->initial_notify & EPD_NOTIFY_PROBE)) {
            p_epd->probe_token = p_data[1];
            p_epd->probe_with_id = length == 3U;
            p_epd->initial_notify |= EPD_NOTIFY_PROBE;
        }
        return;
    }
    if (p_data[0] == EPD_CMD_GET_CONFIG) {
        if (length == 2U && !p_epd->config_read_pending) {
            p_epd->config_read_token = p_data[1];
            p_epd->config_read_pending = true;
        }
        return;
    }
    if (p_data[0] == EPD_CMD_RESOURCE || (!EPD_IS_LITE && p_data[0] == EPD_CMD_EXT)) {
#if !EPD_IS_LITE
        if (p_data[0] == EPD_CMD_EXT &&
            (length < EPD_EXT_HEADER_LEN || !p_epd->is_notification_enabled ||
             (p_data[2] != EPD_EXT_RECORD_BROADCAST && p_data[2] != EPD_EXT_RECORD_IDLE_TIMEOUT &&
             p_data[2] != EPD_EXT_RECORD_CLOCK_TRIM))) return;
#endif
        resource_transfer_receive(p_data, length, p_epd->connection_generation);
        return;
    }
    /* Resource SPI work and maintenance sessions exclude display/config writes. */
    if (epd_command_blocked(p_epd, p_data, length)) return;
    if (!is_bulk_data_command(p_data[0])) {
        NRF_LOG_DEBUG("[EPD]: on_write received command 0x%02x, LEN=%d\n", p_data[0], length);
    }

    if (p_data[0] != EPD_CMD_WRITE_BLOCK) {
        ble_log("[CMD]:%02x/%d", p_data[0], length);
    }


    // 紧急命令绕过队列立即执行
    if (is_urgent_command(p_data[0]) || epd_cmd_is_immediate(p_data[0])) {
        if (!is_bulk_data_command(p_data[0])) {
            NRF_LOG_INFO("[EPD]: Immediate command 0x%02x, bypassing queue\n", p_data[0]);
        }
        epd_execute_command(p_epd, p_data, length);
        return;
    }

    if (epd_cmd_queue_push(&p_epd->cmd_queue, p_data, length)) {
        epd_service_schedule_cmd(p_epd);
    } else {
        epd_command_ack(p_epd, p_data, length, RS_BUSY);
    }
}

/**@brief BLE GATTS写入事件处理函数
 *
 * @details 处理两种类型的写入:
 * 1. CCCD写入:启用/禁用通知,启用时发送配置
 * 2. 特性值写入:调用命令处理函数
 *
 *
 * @param[in] p_epd  EPD服务结构
 * @param[in] p_ble_evt 从BLE协议栈接收的事件指针
 */
static void on_write(ble_epd_t* p_epd, ble_evt_t* p_ble_evt) {
    ble_gatts_evt_write_t* p_evt_write = &p_ble_evt->evt.gatts_evt.params.write;

    // 检查是否是CCCD写入(通知启用/禁用)
    if ((p_evt_write->handle == p_epd->char_handles.cccd_handle) && (p_evt_write->len == 2)) {
#if EPD_FEATURE_IDLE_DISCONNECT
        p_epd->connection_last_activity = app_uptime_seconds();
#endif
        if (ble_srv_is_notification_enabled(p_evt_write->data)) {
            // 通知已启用,发送配置给对端
            NRF_LOG_DEBUG("notification enabled\n");
            p_epd->is_notification_enabled = true;
            ble_log("[SYS]:mtu=%d rst=0x%X", p_epd->max_data_len, get_reset_reason());
            /* Full also reports time when the web client skips connection INIT. */
            /* Report the pre-sync clock even on Lite, without waking the panel for INIT. */
            p_epd->initial_notify |= EPD_NOTIFY_CONNECTED | EPD_NOTIFY_UPTIME | EPD_NOTIFY_TIME;
        } else {
            p_epd->is_notification_enabled = false;
#if EPD_IS_LITE
            epd_lite_control_cancel();
#endif
            p_epd->initial_notify = 0U;
            p_epd->init_ack_pending = false;
            p_epd->mode_ack_pending = false;
            p_epd->bulk_reply_pending = false;
        }
    } else if (p_evt_write->handle == p_epd->char_handles.value_handle) {
        // 特性值写入,处理命令
        epd_service_on_write(p_epd, p_evt_write->data, p_evt_write->len);
    } else {
        // 不做任何事。此事件与此服务无关。
    }
}

/**@brief nRF52811的BLE事件处理函数
 *
 * @param[in] p_ble_evt  BLE事件指针
 * @param[in] p_context  上下文指针(EPD服务结构)
 */
void ble_epd_evt_handler(ble_evt_t const* p_ble_evt, void* p_context) {
    if (p_context == NULL || p_ble_evt == NULL) return;

    ble_epd_t* p_epd = (ble_epd_t*)p_context;
    ble_epd_on_ble_evt(p_epd, (ble_evt_t*)p_ble_evt);
}

/**@brief BLE事件处理函数
 *
 * @details 分发BLE事件到相应的处理函数:
 * - BLE_GAP_EVT_CONNECTED: 连接事件
 * - BLE_GAP_EVT_DISCONNECTED: 断开事件
 * - BLE_GATTS_EVT_WRITE: 写入事件
 *
 * @param[in] p_epd  EPD服务结构
 * @param[in] p_ble_evt BLE事件指针
 */
void ble_epd_on_ble_evt(ble_epd_t* p_epd, ble_evt_t* p_ble_evt) {
    if ((p_epd == NULL) || (p_ble_evt == NULL)) {
        return;
    }

    switch (p_ble_evt->header.evt_id) {
        case BLE_GAP_EVT_CONNECTED:
            on_connect(p_epd, p_ble_evt);
            break;

        case BLE_GAP_EVT_DISCONNECTED:
            on_disconnect(p_epd, p_ble_evt);
            break;

        case BLE_GATTS_EVT_WRITE:
            on_write(p_epd, p_ble_evt);
            break;

        case BLE_GATTS_EVT_HVN_TX_COMPLETE:
            epd_offline_completed(&p_epd->offline, p_ble_evt->evt.gatts_evt.params.hvn_tx_complete.count);
            /* Notification workers use a single non-blocking HVX attempt.
             * Retry only after SoftDevice reports that TX queue space was
             * released, so BLE event handling never sleeps on resources. */
            calendar_annotations_tx_wake(&p_epd->annotations_tx);
            break;

        default:
            // 无需实现。
            break;
    }
}

/**@brief 初始化BLE服务(内部函数)
 *
 * @details 初始化BLE服务,包括:
 * 1. 注册自定义UUID
 * 2. 添加主服务
 * 3. 添加EPD特性(可写、可通知)
 * 4. 添加应用版本特性(只读)
 *
 *
 * @param[in] p_epd  EPD服务结构指针
 *
 * @return 成功返回NRF_SUCCESS,否则返回错误代码
 */
static uint32_t epd_service_init(ble_epd_t* p_epd) {
    ble_uuid_t ble_uuid = {0};
    ble_uuid128_t base_uuid = BLE_UUID_EPD_SVC_BASE;
    ble_add_char_params_t add_char_params;
    /* The tag stays in the signed application image. BLE exposes the version,
     * protocol, capability bits, optional model ID and extended capabilities. */
    static const struct {
        uint8_t tag[8];
        uint8_t app_version[EPD_VERSION_CHAR_LEN];
    } identity __attribute__((used)) = {
#if defined(EPD_PROFILE_SSD1619_420_BW)
        .tag = "EPD420BW",
#elif defined(EPD_PROFILE_SSD1619_420)
        .tag = "EPD420ID",
#else
        .tag = "EPD750ID",
#endif
        .app_version = {
            (uint8_t)APP_VERSION,
            (uint8_t)EPD_FW_PROTO_GEN,
            (uint8_t)EPD_CAPABILITY_LO,
            (uint8_t)EPD_CAPABILITY_HI,
#if defined(EPD_PROFILE_SSD1619_420_BW)
            EPD_SSD1619_420_BW,
#else
            0xFFU,
#endif
            EPD_CAP_EXT_RGB_LED | EPD_CAP_EXT_RGB_PWM | EPD_CAP_EXT_RGB_TIMER | EPD_CAP_EXT_ADV_SCHEDULE |
                EPD_CAP_EXT_CLOCK_ID | EPD_CAP_EXT_CLOCK_TRIM | EPD_CAP_EXT_CLOCK_PROBE | (EPD_IS_LITE ? 0U : EPD_CAP_EXT_PANEL_ON_DEMAND),
            'F', 'W', (uint8_t)EPD_FIRMWARE_REVISION, (uint8_t)(EPD_FIRMWARE_REVISION >> 8),
        },
    };
    /* Compile-time guard: profile capability bits must match the negotiated
     * generation before the characteristic exposes them. */
    typedef char epd_version_char_len_check[
        (sizeof(identity.app_version) == EPD_VERSION_CHAR_LEN) ? 1 : -1];
    (void)sizeof(epd_version_char_len_check);

    // 注册自定义UUID
    VERIFY_SUCCESS(sd_ble_uuid_vs_add(&base_uuid, &ble_uuid.type));

    // 添加主服务
    ble_uuid.uuid = BLE_UUID_EPD_SVC;
    VERIFY_SUCCESS(sd_ble_gatts_service_add(BLE_GATTS_SRVC_TYPE_PRIMARY, &ble_uuid, &p_epd->service_handle));

    // 添加EPD特性(可写、可通知)
    memset(&add_char_params, 0, sizeof(add_char_params));
    add_char_params.uuid = BLE_UUID_EPD_CHAR;
    add_char_params.uuid_type = ble_uuid.type;
    add_char_params.max_len = BLE_EPD_MAX_DATA_LEN;
    add_char_params.init_len = sizeof(uint8_t);
    add_char_params.is_var_len = true;
    add_char_params.char_props.notify = 1;  // 支持通知
    add_char_params.char_props.write = 1;  // 支持写入(带响应)
    add_char_params.char_props.write_wo_resp = 1;  // 支持写入(无响应)
    add_char_params.read_access = SEC_OPEN;
    /* This is the shared, historically unpaired Web Bluetooth command
     * characteristic (including INIT). Requiring encryption here also forces
     * pairing before any ordinary command can run. Font CRC/transactions do
     * not require changing the transport's security contract. */
    add_char_params.write_access = SEC_OPEN;
    add_char_params.cccd_write_access = SEC_OPEN;

    VERIFY_SUCCESS(characteristic_add(p_epd->service_handle, &add_char_params, &p_epd->char_handles));

    // 添加应用版本特性（只读）
    memset(&add_char_params, 0, sizeof(add_char_params));
    add_char_params.uuid = BLE_UUID_APP_VER;
    add_char_params.uuid_type = ble_uuid.type;
    add_char_params.max_len = EPD_VERSION_CHAR_LEN;
    add_char_params.init_len = EPD_VERSION_CHAR_LEN;
    add_char_params.p_init_value = (uint8_t *)identity.app_version;
    add_char_params.char_props.read = 1;
    add_char_params.read_access = SEC_OPEN;

    return characteristic_add(p_epd->service_handle, &add_char_params, &p_epd->app_ver_handles);
}

/**@brief 准备睡眠模式
 *
 * @details 进入睡眠模式前的准备:
 * 1. 关闭LED
 * 2. 配置唤醒引脚
 *
 *
 * @param[in] p_epd  EPD服务结构指针
 */
void ble_epd_sleep_prepare(ble_epd_t* p_epd) {
    EPD_LED_ReleaseRGB();
    /* User shutdown runs in main. Never start a panel transaction in an IRQ. */
#if !EPD_IS_LITE
    if (!__get_IPSR())
#endif
    {
        EPD_ClearBusyAbort();
        epd_panel_retire(p_epd);
    }
    EPD_LED_OFF();
    // 配置唤醒脚
    if (p_epd->config.wakeup_pin != 0xFF
#if EPD_IS_LITE
        && lite_broadcast_wakeup_valid(&p_epd->config)
#endif
    ) {
        nrf_gpio_cfg_sense_input(p_epd->config.wakeup_pin, NRF_GPIO_PIN_NOPULL, NRF_GPIO_PIN_SENSE_HIGH);
    }
}

/**@brief 初始化EPD服务
 *
 * @details 初始化EPD服务的完整流程:
 * 1. 初始化服务结构
 * 2. 初始化命令队列
 * 3. 加载或创建默认配置
 * 4. 加载引脚配置，等待显示操作再上电
 * 5. 添加BLE服务
 *
 *
 * @param[in] p_epd  EPD服务结构指针
 *
 * @return 成功返回NRF_SUCCESS,否则返回错误代码
 */
uint32_t ble_epd_init(ble_epd_t* p_epd) {
    if (p_epd == NULL) return NRF_ERROR_NULL;

    /* Own initialization here so callers need not pre-clear the service. */
    memset(p_epd, 0, sizeof(*p_epd));
    p_epd->max_data_len = BLE_GATT_ATT_MTU_DEFAULT - 3U;
    p_epd->conn_handle = BLE_CONN_HANDLE_INVALID;
    /* Both queues start empty after the service-wide clear above. */
    calendar_annotations_tx_cancel(&p_epd->annotations_tx);
    resource_protocol_set_handler(epd_resource_event, p_epd);

    // 初始化并读取配置
    uint32_t config_err = epd_config_init(&p_epd->config);
    if (config_err != NRF_SUCCESS) return config_err;
    epd_config_read(&p_epd->config);
    epd_annotations_set_service(p_epd);
    calendar_annotations_store_init();
    calendar_annotations_store_on_applied(annotations_store_applied);

    // Invalid persisted fields recover together, using the same validation as updates.
    if (!epd_config_validate(&p_epd->config)) {
        epd_config_defaults(&p_epd->config);
        if (!epd_config_read_pending()) epd_config_write(&p_epd->config);
    }

    // 加载配置
    EPD_GPIO_Load(&p_epd->config);

    // 添加BLE服务
    return epd_service_init(p_epd);
}

/**@brief 通过BLE发送字符串
 *
 * @details 将字符串作为通知发送给BLE对端。
 *
 * @param[in] p_epd    EPD服务结构指针
 * @param[in] p_string 要发送的字符串
 * @param[in] length   字符串长度
 *
 * @return 成功返回NRF_SUCCESS,否则返回错误代码
 */
uint32_t ble_epd_notification_try_send(ble_epd_t* p_epd,
                                               uint8_t* p_string,
                                               uint16_t length)
{
    ble_gatts_hvx_params_t hvx_params;

    if (p_epd == NULL ||
        (p_epd->conn_handle == BLE_CONN_HANDLE_INVALID) ||
        (!p_epd->is_notification_enabled)) {
        return NRF_ERROR_INVALID_STATE;
    }
    if (p_string == NULL || length > p_epd->max_data_len) {
        return NRF_ERROR_INVALID_PARAM;
    }

    memset(&hvx_params, 0, sizeof(hvx_params));
    hvx_params.handle = p_epd->char_handles.value_handle;
    hvx_params.p_data = p_string;
    hvx_params.p_len = &length;
    hvx_params.type = BLE_GATT_HVX_NOTIFICATION;
    uint32_t result;
    CRITICAL_REGION_ENTER();
    result = sd_ble_gatts_hvx(p_epd->conn_handle, &hvx_params);
    if (result == NRF_SUCCESS) {
        bool final_ack = p_epd->offline.state == EPD_OFFLINE_ACK && length >= 4U &&
                         p_string[0] == EPD_RSP_RESOURCE && p_string[1] == 8U &&
                         p_string[3] == RS_OK;
        epd_offline_queued(&p_epd->offline, final_ack);
    }
    CRITICAL_REGION_EXIT();
    return result;
}

uint32_t ble_epd_string_send(ble_epd_t* p_epd, uint8_t* p_string, uint16_t length) {
    /* Notifications are best-effort here.  Retrying synchronously can block
     * the BLE/application event path for 250 ms when the HVX queue is full.
     * Font-specific responses already use the scheduler/TX_COMPLETE path. */
    return ble_epd_notification_try_send(p_epd, p_string, length);
}

/**@brief 定时器事件处理函数,触发GUI更新
 *
 * @details 定期调用以根据当前模式更新显示:
 * - MODE_CALENDAR: 每天00:00:00更新 (timestamp % 86400 == 0)
 * - MODE_CLOCK: 每分钟更新 (timestamp % 60 == 0)
 * - MODE_CLOCK_CALENDAR: 每分钟更新 (timestamp % 60 == 0)
 * - force_update为true时强制更新
 *
 * @param[in] p_epd         EPD服务结构指针
 * @param[in] timestamp     当前Unix时间戳
 * @param[in] force_update  为true时强制更新
 */
void ble_epd_on_timer(ble_epd_t* p_epd, uint32_t timestamp, bool force_update) {
    if (resource_protocol_entered()) return;
    if (force_update || p_epd->config.display_mode == MODE_PICTURE)
        epd_display_retry_reset();
    if (calendar_annotations_rx_active() &&
        (uint32_t)(app_uptime_seconds() - p_epd->annotations_rx_last_activity) >=
            EPD_ANNOTATIONS_RX_TIMEOUT_S) {
        p_epd->annotations_rx_abort_requested = true;
    }

    /* Pictures have no periodic GUI worker to sample the battery. */
    if ((p_epd->low_battery_screen_active && !force_update) || p_epd->config.display_mode == MODE_PICTURE) {
        static uint32_t last_blink;
        uint32_t uptime = app_uptime_seconds();
        if (epd_battery_due(uptime, &last_poll, p_epd->low_battery_screen_active ?
                            LOW_BATTERY_POLL_INTERVAL_S : 60U) || force_update)
            p_epd->battery_poll_pending = true;
        if (p_epd->low_battery_screen_active && !force_update &&
            epd_battery_due(uptime, &last_blink, LOW_BATTERY_LED_BLINK_INTERVAL_S))
            p_epd->battery_blink_pending = true;
    }
    if (p_epd->low_battery_screen_active && !force_update) {
        // 低电量模式下不进行周期刷新，避免屏幕刷新占用SPI导致资源写入失败
        /* A failed last frame is still outstanding work. Its uptime backoff
         * below limits retries; a successful frame restores the battery hold. */
        if (!epd_display_retry_scheduled()) {
            return;
        }
    }

#if EPD_IS_LITE
    if (!lite_time_valid() && !force_update && !epd_display_retry_scheduled()) return;
#endif

    /* Explicit boot/user refreshes may show the missing-resource fallback.
     * Periodic work must wait for a successful activation: retrying an erased
     * font/layout cannot repair it and can starve BLE recovery commands. */
#if EPD_FEATURE_TODO
    const bool startup_pending = epd_resources_load_pending();
#endif
    if ((!force_update && !epd_resources_ready()
#if EPD_FEATURE_TODO
         && !startup_pending
#endif
        ) || p_epd->transfer_ctx.transfer_active) return;
    if (p_epd->is_refreshing && !force_update) {
#if EPD_FEATURE_LITE_TODO
        if (p_epd->config.display_mode == MODE_TODO) p_epd->lite_todo_check_pending = true;
#endif
        return;
    }

    // ========================================================================
    // 跨天判定链 (Cross-day detection)
    // ========================================================================
    // 设备时间戳按本地时区递增，day = timestamp / 86400。日期发生跨天时，对默认
    // 日历/时钟模板统一强制一次全刷：时钟模式平时只对时间做差分局刷，日期/农历
    // 不会随分钟刷新更新；跨天全刷确保午夜后日期、星期、农历立即刷新。
    // 放在低电量早退之后：若跨天恰逢暂停期，恢复后仍能在下一 tick 补触发。
    static uint32_t s_last_tick_day = UINT32_MAX;
    uint32_t current_day = timestamp / 86400U;
    bool day_rolled_over = false;
    epd_refresh_schedule_in_t schedule_in;
    epd_refresh_schedule_out_t decision;
    display_mode_t mode = (display_mode_t)p_epd->config.display_mode;
    bool todo_mode = epd_is_todo_mode(mode);
    bool todo_time_valid = false;
    bool todo_draws_date = false;
#if EPD_FEATURE_TODO
    const bool load_pending = startup_pending || (todo_mode && todo_items_load_pending());
    todo_time_valid = todo_mode && app_time_valid();
    todo_draws_date = todo_time_valid && (mode == MODE_TODO_CALENDAR ||
                      ui_resources_use_calendar(1U << (MODE_TODO - 1U)));
#endif

    if (current_day != s_last_tick_day) {
        day_rolled_over = s_last_tick_day != UINT32_MAX;
        s_last_tick_day = current_day;
    }

    /* A plain fullscreen TODO only needs the day change when its counters or
     * rows change. Custom Full layouts can also draw the current date. */
    if (todo_mode && !todo_draws_date) day_rolled_over = false;
    /* Preserve a failed startup load or Lite TODO frame's backoff across midnight. */
    if (day_rolled_over
#if EPD_FEATURE_TODO
        && !load_pending
#endif
        && !(EPD_FEATURE_LITE_TODO && p_epd->config.display_mode == MODE_TODO))
        epd_display_retry_reset();
    if (!force_update && epd_display_retry_waiting())
        return;

    /* A delayed worker may already have drawn today before the next tick.
     * Do not repeat that successful midnight refresh when the tick catches up. */
    if (p_epd->last_full_clear != 0U &&
        p_epd->last_full_clear / 86400U == current_day) day_rolled_over = false;

#if EPD_FEATURE_TODO
    if (load_pending || (epd_display_retry_scheduled() && (!todo_mode || todo_items_ready())))
#else
    if (epd_display_retry_scheduled())
#endif
        force_update = true;
#if EPD_FEATURE_LITE_TODO
    if (p_epd->config.display_mode == MODE_TODO && !force_update) {
        /* The 10 s tick cannot read the store while main compacts its pages. */
        p_epd->lite_todo_check_pending = true;
        return;
    }
#endif
    if (p_epd->config.display_mode == MODE_CALENDAR &&
        p_epd->last_full_clear / 86400U != current_day) {
        force_update = true;
        p_epd->force_full_refresh = true;
    }

    if (todo_mode && todo_items_ready() &&
        (p_epd->force_full_refresh ||
         (todo_draws_date && p_epd->last_full_clear / 86400U != current_day) ||
         (todo_time_valid && todo_items_selection_changed(timestamp)))) {
        /* Rollover/config/forced redraws can fail without changing the task
         * selection. The split calendar also compares the successfully drawn
         * day, so an old queued frame cannot consume its only rollover tick.
         * Keep retries behind the uptime backoff until BUSY succeeds. */
        force_update = true;
    }
    schedule_in = (epd_refresh_schedule_in_t){
        .mode = mode,
        .timestamp = timestamp,
        .force_update = force_update,
        .low_battery_hold = false,
        .day_rolled = day_rolled_over,
        .last_refresh_start = p_epd->last_refresh_start,
        .transfer_active = p_epd->transfer_ctx.transfer_active,
    };
    decision = epd_refresh_schedule(&schedule_in);
    if (!decision.should_refresh) {
        return;
    }
    if (decision.force_full) {
        p_epd->force_full_refresh = true;
    }
    epd_display_request(p_epd);
}
