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
 * @file EPD_service.h
 * @brief EPD BLE 服务接口与数据结构
 *
 * 包含：
 * - 命令队列（顺序执行）
 * - BLE 服务特性与 UUID
 * - 显示模式、刷新策略相关状态
 */

#ifndef __EPD_SERVICE_H
#define __EPD_SERVICE_H

#include <inttypes.h>
#include <stdbool.h>

#include "ble.h"
#include "ble_srv_common.h"
#include "nrf_sdh_ble.h"
#include "EPD_config.h"
#include "EPD_driver.h"
#include "epd_features.h"
#include "GUI.h"
#include "sdk_config.h"
#include "epd_protocol.h"

/**@brief SoftDevice 观察者入口，转给 ble_epd_on_ble_evt。 */
void ble_epd_evt_handler(ble_evt_t const* p_ble_evt, void* p_context);

#define BLE_EPD_BLE_OBSERVER_PRIO 2  // BLE 事件观察者优先级
/**@brief 定义 BLE EPD 服务实例。
 *
 * @param   _name   实例名称
 * @hideinitializer
 */
#define BLE_EPD_DEF(_name)  \
    static ble_epd_t _name EPD_BSS_SECTION(epd_state); \
    NRF_SDH_BLE_OBSERVER(_name##_obs, BLE_EPD_BLE_OBSERVER_PRIO, ble_epd_evt_handler, &_name)

#define APP_VERSION 0x21  // 调试阶段使用统一版本号，功能由设备能力报告

// EPD 服务的 128 位基础 UUID（自定义服务）
#define BLE_UUID_EPD_SVC_BASE \
    {{0XEC, 0X5A, 0X67, 0X1C, 0XC1, 0XB6, 0X46, 0XFB, 0X8D, 0X91, 0X28, 0XD8, 0X22, 0X36, 0X75, 0X62}}
#define BLE_UUID_EPD_SVC 0x0001   // EPD 服务 UUID
#define BLE_UUID_EPD_CHAR 0x0002  // EPD 特性 UUID（命令和数据）
#define BLE_UUID_APP_VER 0x0003   // 应用版本特性 UUID

#define EPD_SVC_UUID_TYPE BLE_UUID_TYPE_VENDOR_BEGIN  // 自定义 UUID 类型

#define BLE_EPD_MAX_DATA_LEN (NRF_SDH_BLE_GATT_MAX_MTU_SIZE - 3)

/**
 * 传输配置
 */
#define EPD_MAX_BLOCKS  512  /**< 最大块数（96KB / 192B） */
#define EPD_MAX_RETRIES 3    /**< 失败块最大重传次数 */

/**
 * 命令队列配置
 *
 * 作用：
 * 1. 防止命令并发导致驱动冲突（EPD 必须顺序执行）
 * 2. 缓冲 BLE 快速下发的多个命令
 * 3. 刷新等长操作期间仍可接收新命令
 */
#define EPD_CMD_QUEUE_SIZE 2                       /**< 普通命令队列容量（最多 2 条待处理） */
#define EPD_CMD_MAX_DATA_LEN 16U  /**< 普通控制命令最大长度；图片/标注绕过队列 */
typedef char epd_config_fits_control_queue[
    (sizeof(epd_config_t) + 1U <= EPD_CMD_MAX_DATA_LEN) ? 1 : -1];

#include "epd_command_queue.h"
#include "epd_display_queue.h"
#include "calendar_annotations_tx.h"
#include "epd_offline.h"

/**@brief 图像顺序传输上下文（失败后整层重传）
 *
 * - 每块 CRC 校验
 * - 顺序流：出现空洞则从 0 重传
 */
typedef struct {
    uint8_t  session_id;      /**< 会话 ID */
    uint16_t total_blocks;    /**< 总块数 */
    uint16_t received_blocks; /**< 已成功接收块数 */
    uint16_t remaining;       /**< 当前图层尚未写入的解压后字节数 */
    uint8_t continuation;     /**< 本层续块的 cfg */
    uint8_t incomplete_planes; /**< 已写入 RAM 且尚未完成的黑层或红层 */
    volatile bool prepared;        /**< 保留全刷模式，跨同一图片的图层 RESET */
    volatile bool transfer_active; /**< 是否有进行中的传输 */
    bool expired; /**< 传图超时后，须重新写入黑层或清屏才能刷新 */
} image_transfer_ctx_t;

/**@brief EPD 服务状态 */
typedef struct {
    /* Keep frequently accessed byte flags together for short Thumb loads/stores.
     * This is live RAM state only. Wire records have separate layouts. */
    // BLE 通知
    bool is_notification_enabled; /**< 对端是否已开启 RX 特性通知 */
    volatile uint8_t probe_token, probe_with_id;
    volatile uint8_t initial_notify; /**< EPD_NOTIFY_* pending bits, retried from main. */
    volatile bool mode_ack_pending;

    // 刷新控制
    bool force_full_refresh;        /**< 下次 GUI 更新强制全刷（模式切换，避免残影） */
    volatile bool is_refreshing;    /**< 面板操作进行中；中断不得重入 */
    volatile bool low_battery_screen_active; /**< 低电量保持：暂停周期刷新，仍显示月历/时钟 */
    volatile bool battery_poll_pending; /**< Timer requests; main owns ADC/GPIO. */
    volatile bool battery_blink_pending;
    volatile bool gpio_connection_ref; /**< Main-owned INIT/image operation reference */
    volatile bool disconnect_pending;
    volatile bool init_pending;
    volatile bool init_running;
    volatile bool init_ack_pending;
    volatile uint8_t init_model;
    volatile uint8_t init_token;
    uint8_t init_pin_count;
    volatile uint8_t init_prior_commands; /**< INIT 前已排队的命令必须先完成 */
    uint8_t init_ack_token;
    uint8_t init_status;
    /* 首块 WRITE_BLOCK 已在中断登记，主循环准备面板，刷新成功后才切换模式。 */
    volatile bool picture_entry_pending;

    volatile bool annotations_rx_abort_requested;
    bool record_ack_pending;
    volatile bool config_read_pending;
    uint8_t config_read_token;
    epd_display_queue_t display_queue;
    uint8_t bulk_reply_len;
    volatile bool bulk_reply_pending;

    // BLE 连接与句柄
    volatile uint16_t conn_handle; /**< 当前连接句柄；未连接为 BLE_CONN_HANDLE_INVALID */
    volatile uint16_t max_data_len;        /**< 可发给对端的最大数据长度（字节） */
    uint16_t service_handle; /**< EPD 服务句柄（S112 SoftDevice） */
    ble_gatts_char_handles_t char_handles;     /**< EPD 特性句柄 */
    ble_gatts_char_handles_t app_ver_handles;  /**< APP 版本特性句柄 */

    uint32_t last_full_clear;       /**< 上次全屏清除/刷新时间戳（秒）。0 表示从未全刷 */
    volatile uint32_t connection_generation;
    volatile uint32_t image_last_activity;

    uint8_t init_pins[EPD_INIT_PINS_MAX];
    uint8_t mode_ack[4]; /* Shared MODE / CLEAR / REFRESH completion slot. */
    /* 0xA0/0xA1 单槽重发：HVX 满时由中断存入最新副本，主循环补发（latest wins）。 */
    uint8_t bulk_reply[7];
    epd_offline_t offline;

    // EPD 硬件与配置
    const epd_model_t * epd;    /**< 当前 EPD 型号 */
    epd_config_t config; /**< EPD 配置 */

    calendar_annotations_tx_t annotations_tx;
    volatile uint32_t annotations_rx_last_activity;
    uint8_t record_ack[12];
#if EPD_FEATURE_IDLE_DISCONNECT
    volatile uint32_t connection_last_activity;
    bool idle_disconnect_requested;
    bool connection_was_busy;
#endif
#if !EPD_IS_LITE
    volatile bool connect_blink_pending;
#else
    uint8_t time_status_token;
    bool time_status_pending;
    bool time_status_subscribed;
    uint16_t time_status_generation;
    bool annotations_incompatible_pending;
    uint16_t lite_annotations_offset, lite_annotations_total;
    uint32_t lite_annotations_crc, annotations_incompatible_crc;
#endif
#if EPD_FEATURE_LITE_TODO
    volatile bool lite_todo_check_pending;
    uint32_t lite_todo_rendered;
#endif

    // 刷新消抖与校时保护
    uint32_t last_refresh_start; /**< 上一次物理刷新开始时间戳（秒），用于消抖 */
    uint32_t last_set_time_ts;   /**< 上一次接受 SET_TIME 的 uptime 秒数，用于频率限制 */

    // 命令队列
    epd_cmd_queue_t cmd_queue; /**< 顺序执行命令队列 */

    // 图像传输
    image_transfer_ctx_t transfer_ctx; /**< CRC 校验与顺序接收进度 */

} ble_epd_t;

#if EPD_FEATURE_IDLE_DISCONNECT
/* Main only, excluded during DFU/shutdown by the application. No new timer;
 * existing maintenance events drive the idle check. */
void ble_epd_idle_process(ble_epd_t *p_epd);
#endif

/**@brief GUI 更新事件（经 app_scheduler 传递实例，绘制时读取时间） */
#define EPD_GUI_SCHD_EVENT_DATA_SIZE sizeof(void *)

/**@brief 进入睡眠前准备：关 LED、配置唤醒脚；lite 在主循环最终收尾时
 * 休眠已有面板并释放 GPIO 引用，须等待当前面板操作和已受理 Flash 完成。
 *
 * @param[in] p_epd  EPD 服务结构
 */
void ble_epd_sleep_prepare(ble_epd_t* p_epd);
void ble_epd_process(ble_epd_t* p_epd);
uint32_t ble_epd_idle_seconds(const ble_epd_t *p_epd, uint32_t now);
#if EPD_FEATURE_LITE_TODO
bool ble_epd_lite_todo_check_ready(const ble_epd_t *p_epd);
#endif
/* Main consumes this only after the final reply has drained from the BLE TX queue. */
bool ble_epd_take_offline_request(ble_epd_t *p_epd);

/**@brief 初始化 EPD 服务（BLE、配置、驱动）
 *
 * @param[out] p_epd  由应用提供的服务结构，本函数初始化后用于标识该实例
 *
 * @retval NRF_SUCCESS     初始化成功
 * @retval NRF_ERROR_NULL  p_epd 为空
 */
uint32_t ble_epd_init(ble_epd_t* p_epd);

/**@brief 处理 EPD 服务的 BLE 事件
 *
 * 每次从 S112 SoftDevice 收到事件时由应用调用；相关事件在此处理。
 *
 * @param[in] p_epd      EPD 服务结构
 * @param[in] p_ble_evt  SoftDevice 事件
 */
void ble_epd_on_ble_evt(ble_epd_t* p_epd, ble_evt_t* p_ble_evt);

/**@brief 将对端字符串作为 RX 特性通知发出
 *
 * @param[in] p_epd     EPD 服务指针
 * @param[in] p_string  要发送的数据
 * @param[in] length    长度
 *
 * @retval NRF_SUCCESS  发送成功，否则为错误码
 */
uint32_t ble_epd_string_send(ble_epd_t* p_epd, uint8_t* p_string, uint16_t length);

/**@brief 定时器回调：按模式触发 GUI 更新
 *
 * - 日历：每天 00:00:00
 * - 时钟 / 时钟+日历：每分钟
 *
 * @param[in] p_epd         EPD 服务指针
 * @param[in] timestamp     当前 Unix 时间戳
 * @param[in] force_update  为 true 时无视模式强制更新
 */
void ble_epd_on_timer(ble_epd_t* p_epd, uint32_t timestamp, bool force_update);

#endif  // EPD_BLE_H__

/** @} */
