/* Copyright (c) 2014 Nordic Semiconductor. All Rights Reserved.
 * 版权所有 (c) 2014 Nordic Semiconductor。保留所有权利。
 *
 * The information contained herein is property of Nordic Semiconductor ASA.
 * 此处包含的信息为Nordic Semiconductor ASA的财产。
 * Terms and conditions of usage are described in detail in NORDIC
 * SEMICONDUCTOR STANDARD SOFTWARE LICENSE AGREEMENT.
 * 使用条款和条件在NORDIC SEMICONDUCTOR标准软件许可协议中有详细描述。
 *
 * Licensees are granted free, non-transferable use of the information. NO
 * WARRANTY of ANY KIND is provided. This heading must NOT be removed from
 * the file.
 * 被许可方被授予免费的、不可转让的信息使用权。不提供任何形式的保证。
 * 此标题不得从文件中删除。
 *
 */

#include <stdint.h>
#include <string.h>
#include <stdarg.h>

#include "ble.h"
#include "ble_advdata.h"
#include "ble_advertising.h"
#include "epd_advertising.h"
#include "ble_conn_params.h"
#include "ble_dfu.h"
#include "ble_hci.h"
#include "ble_srv_common.h"
#include "nordic_common.h"
#include "nrf.h"
#include "nrf_ble_gatt.h"
#include "nrf_bootloader_info.h"
#include "nrf_sdh.h"
#include "nrf_sdh_ble.h"
#include "nrf_sdh_soc.h"
#include "EPD_service.h"
#include "fonts.h"
#include "app_error.h"
#include "app_scheduler.h"
#include "app_timer.h"
#include "app_util_platform.h"
#include "main.h"
#include "epd_features.h"
#include "epd_ext_protocol.h"
#include "adv_schedule.h"
#if EPD_IS_LITE
#include "lite_time.h"
#include "lite_broadcast.h"
#include "lite_store.h"
#include "lite_holiday_transfer.h"
#else
#include "fm25q04b.h"
#include "resource_protocol.h"
#include "resource_transfer.h"
#endif
#include "epd_resources.h"
#include "nrf_gpio.h"
#include "nrf_gpiote.h"
#include "nrf_drv_wdt.h"
#include "nrf_log.h"
#include "nrf_log_ctrl.h"
#include "nrf_power.h"
#include "nrf_pwr_mgmt.h"
#include "nrf_log_default_backends.h"

#if NRF_LOG_ENABLED
#include "SEGGER_RTT.h"
#endif

#ifdef USE_SYSVIEW
#include "SEGGER_SYSVIEW.h"
#endif

// clang-format off
#define CENTRAL_LINK_COUNT              0                                               /**< Number of central links used by the application. When changing this number remember to adjust the RAM settings*/
                                                                                        /**< 应用程序使用的中心链接数量。更改此数字时请记得调整RAM设置 */
#define PERIPHERAL_LINK_COUNT           1                                               /**< Number of peripheral links used by the application. When changing this number remember to adjust the RAM settings*/
                                                                                        /**< 应用程序使用的外设链接数量。更改此数字时请记得调整RAM设置 */

#define DEVICE_NAME                      "NRF_EPD"                                      /**< Name of device. Will be included in the advertising data. */
                                                                                        /**< 设备名称。将包含在广播数据中。 */
#define APP_ADV_INTERVAL                 EPD_FULL_ADV_INTERVAL                         /**< Advertising interval in 0.625 ms units (250 ms). */
                                                                                        /**< 广播间隔（以0.625毫秒为单位，此值对应250毫秒）。 */
#define APP_ADV_TIMEOUT_IN_SECONDS       120                                            /**< The advertising timeout (in units of seconds). */
                                                                                        /**< 广播超时时间（以秒为单位）。 */

#define APP_BLE_CONN_CFG_TAG            1                                               /**< A tag identifying the SoftDevice BLE configuration. */
                                                                                        /**< 标识SoftDevice BLE配置的标签。 */
#define APP_BLE_OBSERVER_PRIO           3                                               /**< Application's BLE observer priority. You shouldn't need to modify this value. */
                                                                                        /**< 应用程序的BLE观察者优先级。通常不需要修改此值。 */
#define TIMER_TICKS(MS) APP_TIMER_TICKS(MS)

#define MIN_CONN_INTERVAL                MSEC_TO_UNITS(7.5, UNIT_1_25_MS)               /**< Minimum connection interval (7.5 ms) */
                                                                                        /**< 最小连接间隔（7.5毫秒） */
#define MAX_CONN_INTERVAL                MSEC_TO_UNITS(15, UNIT_1_25_MS)                /**< Maximum connection interval (15 ms). */
                                                                                        /**< 最大连接间隔（15毫秒），降低整图传输的逐包调度等待 */
#define SLAVE_LATENCY                    6                                              /**< Slave latency. */
                                                                                        /**< 从机延迟。 */
#define CONN_SUP_TIMEOUT                 MSEC_TO_UNITS(4000, UNIT_10_MS)                /**< Connection supervisory timeout (~4000 ms). */
                                                                                        /**< 连接监督超时（约4000毫秒） */
#define FIRST_CONN_PARAMS_UPDATE_DELAY   TIMER_TICKS(5000)                              /**< Time from initiating event (connect or start of notification) to first time sd_ble_gap_conn_param_update is called (5 seconds). */
                                                                                        /**< 从启动事件（连接或开始通知）到第一次调用sd_ble_gap_conn_param_update的时间（5秒） */
#define NEXT_CONN_PARAMS_UPDATE_DELAY    TIMER_TICKS(30000)                             /**< Time between each call to sd_ble_gap_conn_param_update after the first call (30 seconds). */
                                                                                        /**< 第一次调用后每次调用sd_ble_gap_conn_param_update之间的时间（30秒） */
#define MAX_CONN_PARAMS_UPDATE_COUNT     3                                              /**< Number of attempts before giving up the connection parameter negotiation. */
                                                                                        /**< 放弃连接参数协商前的尝试次数 */

#define SCHED_MAX_EVENT_DATA_SIZE       EPD_GUI_SCHD_EVENT_DATA_SIZE                    /**< Maximum size of scheduler events. */
                                                                                        /**< 调度器事件的最大大小 */
#define SCHED_QUEUE_SIZE                10                                              /**< Maximum number of events in the scheduler queue. */
                                                                                        /**< 调度器队列中的最大事件数 */

#define CLOCK_TIMER_INTERVAL             TIMER_TICKS(EPD_IS_LITE ? 10000 : 1000)                              /**< Clock timer interval (ticks). */
                                                                                        /**< 时钟定时器间隔（滴答数）每1000ms触发一次 */

#define DEAD_BEEF                        0xDEADBEEF                                     /**< Value used as error code on stack dump, can be used to identify stack location on stack unwind. */
                                                                                        /**< 用作栈转储错误代码的值，可用于在栈展开时识别栈位置 */

NRF_BLE_GATT_DEF(m_gatt);                                                               /**< GATT module instance. */
                                                                                        /**< GATT模块实例 */
#if EPD_IS_LITE
static volatile bool m_lite_adv_restart;
static volatile bool m_lite_shutdown_pending;
static bool m_lite_shutdown_draining;
static volatile bool m_lite_shutdown_ready;
bool app_shutdown_pending(void) { return m_lite_shutdown_pending; }
/* The SDK calls this for System OFF, software reset and buttonless DFU.
 * Never parse/write Flash in the observer; the main loop completes the work
 * while SoftDevice and its SOC completion events are still available. */
static bool lite_shutdown_handler(nrf_pwr_mgmt_evt_t event) {
    (void)event;
    m_lite_shutdown_pending = true;
    return m_lite_shutdown_ready;
}
NRF_PWR_MGMT_HANDLER_REGISTER(lite_shutdown_handler, 0);
#else
static volatile bool m_reset_pending;

void app_request_reset(void) { m_reset_pending = true; }

static void app_process_reset(void)
{
    if (!m_reset_pending) return;
    m_reset_pending = false;
    nrf_pwr_mgmt_shutdown(NRF_PWR_MGMT_SHUTDOWN_RESET);
}
#endif
static ble_advertising_t m_advertising;
#if !EPD_IS_LITE
static uint32_t m_applied_policy;
uint32_t app_applied_advertising_policy(void) { return m_applied_policy; }

void app_set_advertising_interval(uint16_t interval)
{
    m_advertising.adv_modes_config.ble_adv_fast_interval = interval;
}

uint16_t app_applied_advertising_interval(void)
{
    return (uint16_t)m_advertising.adv_params.interval;
}
#endif
NRF_SDH_BLE_OBSERVER(m_advertising_ble_obs, BLE_ADV_BLE_OBSERVER_PRIO,
                     epd_advertising_on_ble_evt, &m_advertising);
static volatile bool m_boot_discovery = true;
static volatile bool m_dfu_pending;
static volatile uint16_t                 m_conn_handle = BLE_CONN_HANDLE_INVALID;       /**< Handle of the current connection. */
                                                                                        /**< 当前连接的句柄 */
static const ble_uuid_t m_adv_uuid = {BLE_UUID_EPD_SVC, EPD_SVC_UUID_TYPE};         /**< Universally unique service identifier. */
                                                                                        /**< 通用唯一服务标识符 */

BLE_EPD_DEF(m_epd);                                                                     /**< Structure to identify the EPD Service. */
static volatile bool m_wakeup_armed;
                                                                                        /**< 用于标识EPD服务的结构体 */
static uint32_t                          m_timestamp = 1767225600;                      /**< Current timestamp. */
                                                                                        /**< 当前时间戳，初始值为2026-01-01 00:00:00 UTC */
APP_TIMER_DEF(m_clock_timer_id);                                                        /**< Clock timer. */
                                                                                        /**< 时钟定时器 */
static nrf_drv_wdt_channel_id            m_wdt_channel_id;                              /**< 看门狗定时器通道ID */
static uint32_t                          m_resetreas;                                   /**< 复位原因寄存器值 */
// clang-format on

/* RC 时钟补偿（ppm）：7 天慢约 180 秒，对应 -298；负值补快，正值减慢，0 不补偿。 */
#define APP_CLOCK_CALIBRATION_PPM (-298)

#if APP_CLOCK_CALIBRATION_PPM < -2000 || APP_CLOCK_CALIBRATION_PPM > 2000
#error "APP_CLOCK_CALIBRATION_PPM must be between -2000 and 2000"
#endif

#define CLOCK_TICKS_PER_SECOND (APP_TIMER_CLOCK_FREQ / (APP_TIMER_CONFIG_RTC_FREQUENCY + 1U))

uint32_t get_reset_reason(void) { return m_resetreas; }

/**@brief Callback function for asserts in the SoftDevice.
 * SoftDevice中断言的回调函数
 *
 * @details This function will be called in case of an assert in the SoftDevice.
 * 当SoftDevice中发生断言时将调用此函数
 *
 * @warning This handler is an example only and does not fit a final product. You need to analyze
 *          how your product is supposed to react in case of Assert.
 * 警告：此处理程序仅为示例，不适用于最终产品。您需要分析产品在断言情况下应如何反应。
 * @warning On assert from the SoftDevice, the system can only recover on reset.
 * 警告：当SoftDevice发生断言时，系统只能通过复位来恢复。
 *
 * @param[in] line_num   Line number of the failing ASSERT call.
 *                       失败的ASSERT调用的行号
 * @param[in] file_name  File name of the failing ASSERT call.
 *                       失败的ASSERT调用的文件名
 */
void assert_nrf_callback(uint16_t line_num, const uint8_t* p_file_name) {
    app_error_handler(DEAD_BEEF, line_num, p_file_name);
}

static volatile uint32_t m_uptime_seconds = 1U;
static bool m_clock_started;
static uint32_t m_clock_last_ticks;
static uint32_t m_clock_subsecond_ticks;
static uint32_t m_uptime_subsecond_ticks;
static uint32_t m_clock_calibration_remainder;
#if !EPD_IS_LITE
static volatile bool m_time_valid;

bool app_time_valid(void) { return m_time_valid; }
#endif

/* Called with application interrupts masked. RTC1 is 24 bit: the recurring timer
 * keeps samples less than one wrap apart (1024 s at the default prescaler).
 * Count elapsed ticks, including fractional seconds, rather than callbacks.
 * Positive ppm means the oscillator runs fast; negative ppm means slow. */
static void clock_update_locked(void) {
    uint32_t ticks;
    uint32_t elapsed;

    if (!m_clock_started) return; /* Logging can read time before timers_init. */
    ticks = app_timer_cnt_get();
    elapsed = app_timer_cnt_diff_compute(ticks, m_clock_last_ticks);
    m_clock_last_ticks = ticks;
    /* elapsed * 1e6 / rate = elapsed + elapsed * (-ppm) / rate.
     * Split the product by rate first: at +/-2000 ppm the signed partial
     * product plus its carried remainder fits int32_t. No 64-bit divider. */
    const int32_t rate = 1000000 + APP_CLOCK_CALIBRATION_PPM;
    int32_t scaled = (int32_t)(elapsed % rate) * (-APP_CLOCK_CALIBRATION_PPM) +
                     (int32_t)m_clock_calibration_remainder;
    int32_t correction = (int32_t)(elapsed / rate) * (-APP_CLOCK_CALIBRATION_PPM) + scaled / rate;
    int32_t remainder = scaled % rate;
    if (remainder < 0) { /* Floor, rather than truncate, a negative correction. */
        remainder += rate;
        correction--;
    }
    elapsed = (uint32_t)((int32_t)elapsed + correction);
    m_clock_calibration_remainder = (uint32_t)remainder;
    m_clock_subsecond_ticks += elapsed;
    #if EPD_IS_LITE
    if (lite_time_valid())
#endif
    m_timestamp += m_clock_subsecond_ticks / CLOCK_TICKS_PER_SECOND;
    m_clock_subsecond_ticks %= CLOCK_TICKS_PER_SECOND;
    m_uptime_subsecond_ticks += elapsed;
    m_uptime_seconds += m_uptime_subsecond_ticks / CLOCK_TICKS_PER_SECOND;
    m_uptime_subsecond_ticks %= CLOCK_TICKS_PER_SECOND;
}

/* Share the critical section and RTC update across both time bases under LTO. */
#if defined(__GNUC__)
__attribute__((noinline))
#endif
static uint32_t clock_read_seconds(const volatile uint32_t *counter) {
    uint32_t value;
    CRITICAL_REGION_ENTER();
    clock_update_locked();
    value = *counter;
    CRITICAL_REGION_EXIT();
    return value;
}

uint32_t timestamp(void) {
    return clock_read_seconds(&m_timestamp);
}

uint32_t app_uptime_seconds(void) {
    return clock_read_seconds(&m_uptime_seconds);
}

/* Reset only wall-clock phase. Keep RTC and monotonic uptime running through
 * syncs, so repeated syncs cannot postpone timeout/rate-limit accounting. */
void set_timestamp(uint32_t timestamp) {
    CRITICAL_REGION_ENTER();
    clock_update_locked();
    m_timestamp = timestamp;
#if EPD_IS_LITE
    lite_time_sync(timestamp, 1U, m_uptime_seconds);
#else
    m_time_valid = true;
#endif
    m_clock_subsecond_ticks = 0U;
    CRITICAL_REGION_EXIT();
}

// reload the wdt channel
// 重新加载看门狗定时器通道（喂狗）
void app_feed_wdt(void) {
    nrf_drv_wdt_channel_feed(m_wdt_channel_id);
}

/**@brief 无按钮DFU的SoftDevice处理器状态观察者
 *
 * @details 在进入DFU模式前关闭SoftDevice时调用
 *
 * @param[in] state     SoftDevice状态事件
 * @param[in] p_context 上下文指针（未使用）
 */
static void buttonless_dfu_sdh_state_observer(nrf_sdh_state_evt_t state, void* p_context) {
    if (state == NRF_SDH_EVT_STATE_DISABLED) {
        // Softdevice was disabled before going into reset. Inform bootloader to skip CRC on next boot.
        // Softdevice在复位前被禁用。通知引导加载程序在下次启动时跳过CRC检查。
        nrf_power_gpregret2_set(BOOTLOADER_DFU_SKIP_CRC);

        // Go to system off.
        // 进入系统关闭模式
        nrf_pwr_mgmt_shutdown(NRF_PWR_MGMT_SHUTDOWN_GOTO_SYSOFF);
    }
}

/* nrf_sdh state observer. */
/* nrf_sdh状态观察者 */
NRF_SDH_STATE_OBSERVER(m_buttonless_dfu_state_obs, 0) = {
    .handler = buttonless_dfu_sdh_state_observer,
};

/**@brief 无按钮DFU事件处理函数
 *
 * @details 处理DFU相关事件，包括进入引导加载程序模式的准备和执行
 *
 * @param[in] event DFU事件类型
 */
static void ble_dfu_evt_handler(ble_dfu_buttonless_evt_type_t event) {
    switch (event) {
        case BLE_DFU_EVT_BOOTLOADER_ENTER_PREPARE: {
            m_dfu_pending = true;
#if EPD_IS_LITE
            m_lite_adv_restart = false;
#endif
            NRF_LOG_INFO("Prep DFU");
            // 设备正在准备进入引导加载程序模式

            // Prevent device from advertising on disconnect.
            // 防止设备在断开连接时广播
            m_advertising.adv_modes_config.ble_adv_on_disconnect_disabled = true;

            // Disconnect all other bonded devices that currently are connected.
            // This is required to receive a service changed indication
            // on bootup after a successful (or aborted) Device Firmware Update.
            // 断开所有当前连接的已绑定设备。
            // 这是必需的，以便在成功（或中止）设备固件更新后在启动时接收服务更改指示。
            APP_ERROR_CHECK(sd_ble_gap_disconnect(m_conn_handle, BLE_HCI_REMOTE_USER_TERMINATED_CONNECTION));
            break;
        }

        case BLE_DFU_EVT_BOOTLOADER_ENTER:
            NRF_LOG_INFO("Enter DFU");
            // 设备将进入引导加载程序模式
            break;

        case BLE_DFU_EVT_BOOTLOADER_ENTER_FAILED:
            m_dfu_pending = false;
#if EPD_IS_LITE
            m_lite_adv_restart = true;
#endif
            NRF_LOG_ERROR("DFU fail async");
            // 进入引导加载程序模式的请求异步失败
            APP_ERROR_CHECK(false);
            break;

        case BLE_DFU_EVT_RESPONSE_SEND_ERROR:
            m_dfu_pending = false;
#if EPD_IS_LITE
            m_lite_adv_restart = true;
#endif
            NRF_LOG_ERROR("Resp fail");
            // 向客户端发送响应的请求失败
            APP_ERROR_CHECK(false);
            break;

        default:
            NRF_LOG_ERROR("DFU unknown evt");
            // 来自ble_dfu_buttonless的未知事件
            break;
    }
}

/**@brief 时钟定时器超时处理函数
 *
 * @details 根据当前唤醒周期更新时间戳和 EPD 定时事件
 *
 * @param[in] p_context 上下文指针（未使用）
 */
static void clock_timer_timeout_handler(void* p_context) {
    UNUSED_PARAMETER(p_context);

    ble_epd_on_timer(&m_epd, timestamp(), false);
}

/**@brief Function for the Event Scheduler initialization.
 * 事件调度器初始化函数
 *
 * @details 初始化应用程序事件调度器，用于处理延迟执行的事件
 */
static void scheduler_init(void) { APP_SCHED_INIT(SCHED_MAX_EVENT_DATA_SIZE, SCHED_QUEUE_SIZE); }

/**@brief Function for the Timer initialization.
 * 定时器初始化函数
 *
 * @details Initializes the timer module. This creates and starts application timers.
 * 初始化定时器模块。创建并启动应用程序定时器。
 */
#if !EPD_IS_LITE && defined(__GNUC__)
/* Keep the one-time RTC setup out of Full's large main() under GCC LTO. */
__attribute__((noinline))
#endif
static void timers_init(void) {
    // Initialize timer module.
    // 初始化定时器模块
    APP_ERROR_CHECK(app_timer_init());
    // Create timers.
    // 创建定时器
    // 创建时钟定时器，模式为重复触发，超时处理函数为clock_timer_timeout_handler
    APP_ERROR_CHECK(app_timer_create(&m_clock_timer_id, APP_TIMER_MODE_REPEATED, clock_timer_timeout_handler));
}

/**@brief Function for starting application timers.
 * 启动应用程序定时器函数
 *
 * @details 启动时钟定时器，开始定期更新时间戳
 */
static void application_timers_start(void) {
    /* Keep RTC1 running throughout System ON, including during time sync. */
    CRITICAL_REGION_ENTER();
    m_clock_last_ticks = app_timer_cnt_get();
    APP_ERROR_CHECK(app_timer_start(m_clock_timer_id, CLOCK_TIMER_INTERVAL, NULL));
    m_clock_started = true;
    CRITICAL_REGION_EXIT();
}

/**@brief Function for putting the chip into sleep mode.
 * 使芯片进入睡眠模式的函数
 *
 * @note This function will not return.
 * 注意：此函数不会返回
 *
 * @details 进入深度睡眠模式以最小化功耗，在EPD准备完成后关闭系统
 */
void sleep_mode_enter(void) {
    NRF_LOG_DEBUG("Entering deep sleep mode\n");
    // 进入深度睡眠模式
    NRF_LOG_FINAL_FLUSH();  // 刷新日志缓冲区
    EPD_DelayMs(100);       // 延迟100ms确保日志输出完成

    /* lite retires panel/GPIO in the main shutdown pump, after the current
     * render/command returns and accepted Flash operations have completed. */
    if (!EPD_IS_LITE) ble_epd_sleep_prepare(&m_epd);
#if !EPD_IS_LITE
    /* System OFF bypasses the normal end-of-loop idle path. */
    if (!__get_IPSR()) (void)fm25q04b_sleep();
#endif
    nrf_pwr_mgmt_shutdown(NRF_PWR_MGMT_SHUTDOWN_GOTO_SYSOFF);  // 关闭系统电源
}

#if EPD_IS_LITE
static void lite_shutdown_process(void) {
    if (!m_lite_shutdown_pending) return;
    if (!m_lite_shutdown_draining) {
        m_lite_shutdown_draining = true;
        m_lite_adv_restart = false;
        lite_holiday_disconnected(); /* discard uncommitted upload lease */
        lite_time_prepare_shutdown(timestamp(), app_uptime_seconds());
    }
    if (!epd_config_busy() && !lite_store_busy() &&
        lite_time_shutdown_ready(timestamp(), app_uptime_seconds())) {
        ble_epd_sleep_prepare(&m_epd);
        m_lite_shutdown_ready = true;
        nrf_pwr_mgmt_shutdown(NRF_PWR_MGMT_SHUTDOWN_CONTINUE);
    }
}
#endif

/**@brief Function for initializing services that will be used by the application.
 * 初始化应用程序将使用的服务
 *
 * @details 初始化EPD服务和DFU服务
 */
static void services_init(void) {
    // Initialize EPD Service.
    // 初始化EPD服务
    APP_ERROR_CHECK(ble_epd_init(&m_epd));  // 初始化EPD服务

    // 初始化无按钮DFU服务
    ble_dfu_buttonless_init_t dfus_init = {0};
    dfus_init.evt_handler = ble_dfu_evt_handler;  // 设置DFU事件处理函数
    APP_ERROR_CHECK(ble_dfu_buttonless_init(&dfus_init));
}

/**@brief Function for the GAP initialization.
 * GAP初始化函数
 *
 * @details This function will set up all the necessary GAP (Generic Access Profile) parameters of
 *          the device. It also sets the permissions and appearance.
 * 此函数将设置设备所有必要的GAP（通用访问配置文件）参数。
 * 它还设置权限和外观。
 */
static void gap_params_init(void) {
    char device_name[20];
    ble_gap_addr_t addr;
    ble_gap_conn_params_t gap_conn_params;
    ble_gap_conn_sec_mode_t sec_mode;

    BLE_GAP_CONN_SEC_MODE_SET_OPEN(&sec_mode);  // 设置为开放安全模式（无加密）
    APP_ERROR_CHECK(sd_ble_gap_addr_get(&addr));  // 获取设备蓝牙地址

    // 打印蓝牙MAC地址
    NRF_LOG_INFO("Bluetooth MAC Address: %02X:%02X:%02X:%02X:%02X:%02X\n", addr.addr[5], addr.addr[4], addr.addr[3],
                 addr.addr[2], addr.addr[1], addr.addr[0]);

    // 根据MAC地址后两位生成唯一设备名称，例如：NRF_EPD_1234
    {
        static const char hex[] = "0123456789ABCDEF";
        size_t len = strlen(DEVICE_NAME);

        memcpy(device_name, DEVICE_NAME, len);
        device_name[len++] = '_';
        device_name[len++] = hex[addr.addr[1] >> 4];
        device_name[len++] = hex[addr.addr[1] & 0x0F];
        device_name[len++] = hex[addr.addr[0] >> 4];
        device_name[len++] = hex[addr.addr[0] & 0x0F];
        device_name[len] = '\0';
    }
    APP_ERROR_CHECK(sd_ble_gap_device_name_set(&sec_mode, (const uint8_t*)device_name, strlen(device_name)));

    // 设置GAP连接参数
    memset(&gap_conn_params, 0, sizeof(gap_conn_params));

    gap_conn_params.min_conn_interval = MIN_CONN_INTERVAL;  // 最小连接间隔
    gap_conn_params.max_conn_interval = MAX_CONN_INTERVAL;  // 最大连接间隔
    gap_conn_params.slave_latency = SLAVE_LATENCY;          // 从机延迟
    gap_conn_params.conn_sup_timeout = CONN_SUP_TIMEOUT;    // 连接监督超时

    APP_ERROR_CHECK(sd_ble_gap_ppcp_set(&gap_conn_params));  // 设置外围首选连接参数
}

/**@brief Function for handling an event from the Connection Parameters Module.
 * 连接参数模块事件处理函数
 *
 * @details This function will be called for all events in the Connection Parameters Module
 *          which are passed to the application.
 * 此函数将被所有传递给应用程序的连接参数模块事件调用。
 *
 * @note All this function does is to disconnect. This could have been done by simply setting
 *       the disconnect_on_fail config parameter, but instead we use the event handler
 *       mechanism to demonstrate its use.
 * 注意：此函数所做的只是断开连接。这可以通过简单地设置disconnect_on_fail配置参数来完成，
 * 但我们使用事件处理程序机制来演示其用法。
 *
 * @param[in] p_evt  Event received from the Connection Parameters Module.
 *                   从连接参数模块接收到的事件
 */
static void on_conn_params_evt(ble_conn_params_evt_t* p_evt) {
    if (p_evt->evt_type == BLE_CONN_PARAMS_EVT_FAILED) {
        // Do not force disconnect on parameter update failure; keep connection for better
        // compatibility and long transfers, just log the event.
        // 参数更新失败时不强制断开连接；保持连接以获得更好的兼容性和长时间传输，只记录事件。
        NRF_LOG_WARNING("Conn params update failed, keeping connection");
    }
}

/**@brief Function for handling errors from the Connection Parameters module.
 * 连接参数模块错误处理函数
 *
 * @param[in] nrf_error  Error code containing information about what went wrong.
 *                       包含错误信息的错误代码
 */
static void conn_params_error_handler(uint32_t nrf_error) { APP_ERROR_HANDLER(nrf_error); }

/**@brief Function for initializing the Connection Parameters module.
 * 连接参数模块初始化函数
 *
 * @details 设置连接参数更新的时间和重试次数
 */
static void conn_params_init(void) {
    ble_conn_params_init_t cp_init;

    memset(&cp_init, 0, sizeof(cp_init));

    cp_init.p_conn_params = NULL;  // 使用GAP中设置的连接参数
    cp_init.first_conn_params_update_delay = FIRST_CONN_PARAMS_UPDATE_DELAY;  // 第一次更新延迟（5秒）
    cp_init.next_conn_params_update_delay = NEXT_CONN_PARAMS_UPDATE_DELAY;    // 后续更新延迟（30秒）
    cp_init.max_conn_params_update_count = MAX_CONN_PARAMS_UPDATE_COUNT;      // 最大尝试次数（3次）
    cp_init.start_on_notify_cccd_handle = BLE_GATT_HANDLE_INVALID;            // 不在通知启用时触发更新
    cp_init.disconnect_on_fail = false;  // 失败时不断开连接，以保持兼容性
    cp_init.evt_handler = on_conn_params_evt;          // 事件处理函数
    cp_init.error_handler = conn_params_error_handler;  // 错误处理函数

    APP_ERROR_CHECK(ble_conn_params_init(&cp_init));  // 初始化连接参数模块
}

/**@brief 启动BLE广播
 *
 * @details 以快速模式启动BLE广播，使设备可被发现和连接
 */
static void advertising_start(void) {
#if EPD_IS_LITE
    bool on_demand = lite_broadcast_on_demand() && lite_broadcast_wakeup_valid(&m_epd.config);
    m_advertising.adv_modes_config.ble_adv_fast_interval = lite_broadcast_interval();
    m_advertising.adv_modes_config.ble_adv_fast_timeout = on_demand ? APP_ADV_TIMEOUT_IN_SECONDS * 100U : 0U;
    lite_broadcast_applied(on_demand);
#else
    m_applied_policy = epd_config_ble_settings().adv_policy;
#endif
    NRF_LOG_INFO("advertising start\n");
    // 开始广播
    APP_ERROR_CHECK(epd_advertising_start(&m_advertising));
}

/* The wakeup pin is the only GPIOTE user in this firmware. Configure the
 * low-power PIN_CNF SENSE bit and the GPIOTE PORT event directly instead of
 * linking the generic nrfx GPIOTE driver, which costs roughly 1 KiB of flash
 * and 92 B of .bss. The observable behavior is unchanged: a low-to-high edge
 * on the wakeup pin ends the advertising-timeout wait and restarts
 * advertising. Keep the priority identical to GPIOTE_CONFIG_IRQ_PRIORITY (6)
 * so the interrupt stays valid next to the SoftDevice. */
#define WAKEUP_GPIO_IRQ_PRIORITY 6U
static uint8_t m_wakeup_pin = 0xFFU;

static void gpiote_disable_wakeup(void) {
    if (m_wakeup_pin != 0xFFU) {
        nrf_gpio_cfg_sense_set(m_wakeup_pin, NRF_GPIO_PIN_NOSENSE);
        m_wakeup_pin = 0xFFU;
    }
    nrf_gpiote_int_disable((uint32_t)NRF_GPIOTE_INT_PORT_MASK);  // 禁用 PORT 事件中断
    nrf_gpiote_event_clear(NRF_GPIOTE_EVENTS_PORT);
    NVIC_DisableIRQ(GPIOTE_IRQn);
    NVIC_ClearPendingIRQ(GPIOTE_IRQn);
    m_wakeup_armed = false;
}

/**@brief GPIO PORT 事件处理函数
 *
 * @details 唤醒引脚检测到低到高电平变化时调用，结束广播超时等待并重新广播
 */
void GPIOTE_IRQHandler(void) {
    if (!nrf_gpiote_event_is_set(NRF_GPIOTE_EVENTS_PORT)) {
        return;
    }
    nrf_gpiote_event_clear(NRF_GPIOTE_EVENTS_PORT);
    gpiote_disable_wakeup();
#if EPD_IS_LITE
    m_lite_adv_restart = true;
#else
    advertising_start();  // 开始广播
#endif
}

/**@brief 设置唤醒引脚
 *
 * @details 配置GPIO引脚为输入模式，检测低到高电平变化以唤醒设备
 *
 * @param[in] pin 要配置为唤醒引脚的GPIO引脚号
 */
static void setup_wakeup_pin(uint32_t pin) {
    if (m_wakeup_armed) return;
    NRF_LOG_DEBUG("Setting up wakeup pin\n");

    nrf_gpio_cfg_input(pin, NRF_GPIO_PIN_NOPULL);
    nrf_gpio_cfg_sense_set(pin, NRF_GPIO_PIN_SENSE_HIGH);  // 低到高触发
    m_wakeup_pin = (uint8_t)pin;
    m_wakeup_armed = true;
    nrf_gpiote_event_clear(NRF_GPIOTE_EVENTS_PORT);
    nrf_gpiote_int_enable((uint32_t)NRF_GPIOTE_INT_PORT_MASK);
    NVIC_ClearPendingIRQ(GPIOTE_IRQn);
    NVIC_SetPriority(GPIOTE_IRQn, WAKEUP_GPIO_IRQ_PRIORITY);
    NVIC_EnableIRQ(GPIOTE_IRQn);
}

/* Main only, after the final response leaves the TX queue. Disconnect the
 * central; the advertising module retains its normal restart/timeout policy. */
static void disconnect_for_run(void)
{
    if (m_conn_handle != BLE_CONN_HANDLE_INVALID) {
        uint32_t result = sd_ble_gap_disconnect(m_conn_handle, BLE_HCI_REMOTE_USER_TERMINATED_CONNECTION);
        if (result != NRF_ERROR_INVALID_STATE) APP_ERROR_CHECK(result);
    }
}

/**@brief Function for handling advertising events.
 * 广播事件处理函数
 *
 * @details This function will be called for advertising events which are passed to the application.
 * 此函数将被传递给应用程序的广播事件调用。
 *
 * @param[in] ble_adv_evt  Advertising event.
 *                         广播事件
 */
static void on_adv_evt(ble_adv_evt_t ble_adv_evt) {
    switch (ble_adv_evt) {
        case BLE_ADV_EVT_FAST:
            // 快速广播模式启动
            break;
        case BLE_ADV_EVT_IDLE:
#if EPD_IS_LITE
            if (!m_dfu_pending && !m_lite_shutdown_pending) {
                if (lite_broadcast_on_demand() && lite_broadcast_wakeup_valid(&m_epd.config))
                    setup_wakeup_pin(m_epd.config.wakeup_pin);
                else
                    m_lite_adv_restart = true;
            }
            break;
#endif
            if (!epd_resources_ready() && m_epd.config.display_mode != MODE_PICTURE) {
                advertising_start(); /* Missing resources must remain repairable. */
                break;
            }
            // 广播超时（120秒后）
            NRF_LOG_INFO("advertising timeout\n");
            if (EPD_FEATURE_ON_DEMAND_WAKEUP && m_epd.config.wakeup_pin != 0xFF) {
                if (m_epd.config.display_mode == MODE_PICTURE)
                    sleep_mode_enter();  // 图片模式：进入深度睡眠
                else
                    setup_wakeup_pin(m_epd.config.wakeup_pin);  // 其他模式：设置唤醒引脚
            } else {
                advertising_start();  // 未配置唤醒引脚：继续广播
            }
            break;
        default:
            break;
    }
}

/* A browser can lose the link during service discovery. Only consume the
 * original boot window when the client actually uses the EPD service. */
static void boot_discovery_write(const ble_gatts_evt_write_t *write)
{
    if ((write->handle == m_epd.char_handles.value_handle && write->len) ||
        (write->handle == m_epd.char_handles.cccd_handle && write->len == 2U &&
         ble_srv_is_notification_enabled(write->data)))
        m_boot_discovery = false;
}

/**@brief Function for the application's SoftDevice event handler.
 * 应用程序的SoftDevice事件处理函数
 *
 * @param[in] p_ble_evt SoftDevice event.
 *                      SoftDevice事件
 */
static void on_ble_evt(ble_evt_t* p_ble_evt) {
    switch (p_ble_evt->header.evt_id) {
        case BLE_GAP_EVT_CONNECTED:
            // BLE连接建立事件
            NRF_LOG_INFO("CONNECTED\n");
            m_advertising.adv_mode_current = BLE_ADV_MODE_IDLE;
            m_conn_handle = p_ble_evt->evt.gap_evt.conn_handle;  // 保存连接句柄
            {
                const ble_gap_conn_params_t* params =
                    &p_ble_evt->evt.gap_evt.params.connected.conn_params;
                NRF_LOG_INFO("[BLE] connected interval=%u.%02ums latency=%u timeout=%ums",
                             params->max_conn_interval * 5U / 4U,
                             (params->max_conn_interval & 0x03U) * 25U,
                             params->slave_latency,
                             params->conn_sup_timeout * 10U);
            }
            break;

        case BLE_GAP_EVT_DISCONNECTED: {
            // BLE断开连接事件
            uint8_t reason = p_ble_evt->evt.gap_evt.params.disconnected.reason;
            NRF_LOG_INFO("DISCONNECTED, reason=0x%02X\n", reason);
            m_conn_handle = BLE_CONN_HANDLE_INVALID;
#if EPD_IS_LITE
            if (!m_dfu_pending && !m_lite_shutdown_pending) m_lite_adv_restart = true;
#endif
            // 清除连接句柄
            break;
        }
        case BLE_GAP_EVT_CONN_PARAM_UPDATE: {
            const ble_gap_conn_params_t* params =
                &p_ble_evt->evt.gap_evt.params.conn_param_update.conn_params;
            NRF_LOG_INFO("[BLE] conn interval=%u.%02ums latency=%u timeout=%ums",
                         params->max_conn_interval * 5U / 4U,
                         (params->max_conn_interval & 0x03U) * 25U,
                         params->slave_latency,
                         params->conn_sup_timeout * 10U);
        } break;
        case BLE_GAP_EVT_PHY_UPDATE_REQUEST: {
            // PHY更新请求事件（用于支持2M PHY等）
            NRF_LOG_DEBUG("PHY update request.");
            ble_gap_phys_t const phys = {
                .rx_phys = BLE_GAP_PHY_AUTO,  // 自动选择接收PHY
                .tx_phys = BLE_GAP_PHY_AUTO,  // 自动选择发送PHY
            };
            APP_ERROR_CHECK(sd_ble_gap_phy_update(p_ble_evt->evt.gap_evt.conn_handle, &phys));
        } break;
        case BLE_GAP_EVT_PHY_UPDATE: {
            const ble_gap_evt_phy_update_t* phy = &p_ble_evt->evt.gap_evt.params.phy_update;
            NRF_LOG_INFO("[BLE] PHY status=0x%02x tx=%u rx=%u",
                         phy->status, phy->tx_phy, phy->rx_phy);
        } break;

        case BLE_GAP_EVT_SEC_PARAMS_REQUEST: {
            /* Keep the existing unpaired protocol. Enabling Just Works on
             * the shared command characteristic breaks existing browser
             * initialization and does not authenticate a device owner. */
            APP_ERROR_CHECK(sd_ble_gap_sec_params_reply(
                p_ble_evt->evt.gap_evt.conn_handle,
                BLE_GAP_SEC_STATUS_PAIRING_NOT_SUPP,
                NULL,
                NULL));
            break;
        }

        case BLE_GATTS_EVT_WRITE:
            boot_discovery_write(&p_ble_evt->evt.gatts_evt.params.write);
            break;

        case BLE_GATTS_EVT_SYS_ATTR_MISSING:
            // No system attributes have been stored.
            // 没有存储系统属性，设置为空
            APP_ERROR_CHECK(sd_ble_gatts_sys_attr_set(m_conn_handle, NULL, 0, 0));
            break;

        case BLE_GATTC_EVT_TIMEOUT:
            // Disconnect on GATT Client timeout event.
            // GATT客户端超时，断开连接
            APP_ERROR_CHECK(
                sd_ble_gap_disconnect(p_ble_evt->evt.gattc_evt.conn_handle, BLE_HCI_REMOTE_USER_TERMINATED_CONNECTION));
            break;

        case BLE_GATTS_EVT_TIMEOUT:
            // Disconnect on GATT Server timeout event.
            // GATT服务器超时，断开连接
            APP_ERROR_CHECK(
                sd_ble_gap_disconnect(p_ble_evt->evt.gatts_evt.conn_handle, BLE_HCI_REMOTE_USER_TERMINATED_CONNECTION));
            break;

        default:
            // No implementation needed.
            // 无需处理的其他事件
            break;
    }
}

/**@brief Function for handling BLE events.
 * BLE事件处理函数
 *
 * @param[in]   p_ble_evt   Bluetooth stack event.
 *                          蓝牙协议栈事件
 * @param[in]   p_context   Unused.
 *                          未使用的上下文指针
 */
static void ble_evt_handler(ble_evt_t const* p_ble_evt, void* p_context) {
    UNUSED_PARAMETER(p_context);

    on_ble_evt((ble_evt_t*)p_ble_evt);  // 调用BLE事件处理函数
}

/**@brief Function for the SoftDevice initialization.
 * SoftDevice初始化函数
 *
 * @details This function initializes the SoftDevice and the BLE event interrupt.
 * 此函数初始化SoftDevice和BLE事件中断。
 */
static void ble_stack_init(void) {
    // 使用新的SoftDevice处理器接口
    APP_ERROR_CHECK(nrf_sdh_enable_request());  // 请求启用SoftDevice

    // Configure the BLE stack using the default settings.
    // Fetch the start address of the application RAM.
    // 使用默认设置配置BLE协议栈
    // 获取应用程序RAM的起始地址
    uint32_t ram_start = 0;
    APP_ERROR_CHECK(nrf_sdh_ble_default_cfg_set(APP_BLE_CONN_CFG_TAG, &ram_start));

    // Enable BLE stack.
    // 启用BLE协议栈
    APP_ERROR_CHECK(nrf_sdh_ble_enable(&ram_start));

    // Register a handler for BLE events.
    // 注册BLE事件处理程序
    NRF_SDH_BLE_OBSERVER(m_ble_observer, APP_BLE_OBSERVER_PRIO, ble_evt_handler, NULL);
}

/**@brief Function for handling events from the GATT library.
 * GATT库事件处理函数
 *
 * @details 处理MTU交换事件，更新最大数据长度
 *
 * @param[in] p_gatt 指向GATT实例的指针
 * @param[in] p_evt  GATT事件
 */
void gatt_evt_handler(nrf_ble_gatt_t* p_gatt, nrf_ble_gatt_evt_t const* p_evt) {
    if ((m_conn_handle == p_evt->conn_handle) && (p_evt->evt_id == NRF_BLE_GATT_EVT_ATT_MTU_UPDATED)) {
        // ATT MTU已更新，计算最大数据长度
        // MTU - 3字节的ATT操作码和句柄 = 可用数据长度
        m_epd.max_data_len = p_evt->params.att_mtu_effective - 3;
        /* Negotiation may finish after the initial 20-byte notification. */
        if (m_epd.is_notification_enabled) m_epd.initial_notify |= EPD_NOTIFY_MTU;
        NRF_LOG_INFO("Data len is set to 0x%X(%d)", m_epd.max_data_len, m_epd.max_data_len);
    }
    NRF_LOG_DEBUG("ATT MTU exchange completed. central 0x%x peripheral 0x%x", p_gatt->att_mtu_desired_central,
                  p_gatt->att_mtu_desired_periph);
}

#if BLE_LOG_REDIRECT_ALL_NRF_LOG
static void long_to_str(char **out, char *end, long val, int radix, int width, char pad, bool sign, bool upper) {
    char buf[12];  // max 10 digits for 32-bit + sign + NUL
    int len = 0;
    unsigned long uval = val;
    if (sign && val < 0) {
        uval = -val;
        if (*out < end) {
            *(*out)++ = '-';
        }
    }
    do {
        int rem = uval % radix;
        buf[len++] = (rem < 10) ? (rem + '0') : (rem - 10 + (upper ? 'A' : 'a'));
        uval /= radix;
    } while (uval > 0);
    
    while (len < width && *out < end) {
        *(*out)++ = pad;
        width--;
    }
    while (len > 0 && *out < end) {
        *(*out)++ = buf[--len];
    }
}

static int mini_vsnprintf(char *buf, size_t size, const char *format, va_list args) {
    if (size == 0) return 0;
    char *p = buf;
    char *end = buf + size - 1;
    const char *f = format;
    
    while (*f && p < end) {
        if (*f != '%') {
            *p++ = *f++;
            continue;
        }
        f++; // Skip '%'
        
        char pad = ' ';
        int width = 0;
        if (*f == '0') {
            pad = '0';
            f++;
        }
        while (*f >= '0' && *f <= '9') {
            width = width * 10 + (*f - '0');
            f++;
        }
        
        bool is_long = false;
        if (*f == 'l') {
            is_long = true;
            f++;
        }
        
        if (*f == 'd') {
            long val = is_long ? va_arg(args, long) : va_arg(args, int);
            long_to_str(&p, end, val, 10, width, pad, true, false);
            f++;
        } else if (*f == 'u') {
            unsigned long val = is_long ? va_arg(args, unsigned long) : va_arg(args, unsigned int);
            long_to_str(&p, end, val, 10, width, pad, false, false);
            f++;
        } else if (*f == 'x' || *f == 'X') {
            unsigned long val = is_long ? va_arg(args, unsigned long) : va_arg(args, unsigned int);
            long_to_str(&p, end, val, 16, width, pad, false, (*f == 'X'));
            f++;
        } else if (*f == 's') {
            const char *s = va_arg(args, const char *);
            if (!s) s = "(null)";
            while (*s && p < end) {
                *p++ = *s++;
            }
            f++;
        } else if (*f == 'c') {
            *p++ = (char)va_arg(args, int);
            f++;
        } else {
            *p++ = *f++;
        }
    }
    *p = '\0';
    return p - buf;
}

/**@brief BLE log redirect function to send logs via EPD service notification.
 */
void ble_log(const char *format, ...) {
    // Reentrance guard: ble_log calls sd_ble_gatts_hvx which must not
    // be invoked recursively (e.g. NRF_LOG inside a BLE event handler
    // that itself triggers another NRF_LOG).
    static volatile bool in_ble_log = false;
    if (in_ble_log) return;
    if (m_epd.conn_handle == BLE_CONN_HANDLE_INVALID || !m_epd.is_notification_enabled) {
        return;
    }
    in_ble_log = true;

    char buf[80];
    va_list args;
    va_start(args, format);
    int len = mini_vsnprintf(buf, sizeof(buf), format, args);
    va_end(args);

    if (len > 0) {
        uint16_t send_len = (len < (int)sizeof(buf)) ? len : (sizeof(buf) - 1);
        if (send_len > m_epd.max_data_len) {
            send_len = m_epd.max_data_len;
        }
        ble_epd_string_send(&m_epd, (uint8_t*)buf, send_len);
    }
    in_ble_log = false;
}

void ble_log_hexdump(const void *p_data, uint16_t len) {
    if (m_epd.conn_handle == BLE_CONN_HANDLE_INVALID || !m_epd.is_notification_enabled || p_data == NULL || len == 0) {
        return;
    }

    char buf[64];
    int offset = 0;
    const uint8_t *data = (const uint8_t *)p_data;
    for (uint16_t i = 0; i < len && offset < sizeof(buf) - 4; i++) {
        uint8_t byte = data[i];
        uint8_t high = byte >> 4;
        uint8_t low = byte & 0x0F;
        buf[offset++] = (high < 10) ? (high + '0') : (high - 10 + 'A');
        buf[offset++] = (low < 10) ? (low + '0') : (low - 10 + 'A');
        buf[offset++] = ' ';
    }
    if (offset > 0) {
        uint16_t send_len = (offset < sizeof(buf)) ? offset : (sizeof(buf) - 1);
        if (send_len > m_epd.max_data_len) {
            send_len = m_epd.max_data_len;
        }
        ble_epd_string_send(&m_epd, (uint8_t*)buf, send_len);
    }
}
#endif

/**@brief Function for initializing the GATT library.
 * GATT库初始化函数
 *
 * @details 初始化GATT模块并设置最大MTU大小
 */
void gatt_init(void) {
    APP_ERROR_CHECK(nrf_ble_gatt_init(&m_gatt, gatt_evt_handler));  // 初始化GATT并注册事件处理函数
    APP_ERROR_CHECK(nrf_ble_gatt_att_mtu_periph_set(&m_gatt, NRF_SDH_BLE_GATT_MAX_MTU_SIZE));  // 设置外设MTU大小
}

/* app_timer2 drains queued operations before deciding whether to stop RTC1.
 * Submit both requests under the same mask so the RTC never sees an empty
 * timer list, even with APP_TIMER_KEEPS_RTC_ACTIVE=0. */
static void clock_set_period(uint32_t ticks)
{
    static uint32_t period = CLOCK_TIMER_INTERVAL;
    if (period == ticks) return;
    CRITICAL_REGION_ENTER();
    uint32_t err = app_timer_stop(m_clock_timer_id);
    if (err == NRF_SUCCESS) err = app_timer_start(m_clock_timer_id, ticks, NULL);
    APP_ERROR_CHECK(err);
    period = ticks;
    CRITICAL_REGION_EXIT();
}

/* Evaluate only while disconnected. The SoftDevice owns the active link. */
static void advertising_process(void)
{
    if (m_conn_handle != BLE_CONN_HANDLE_INVALID || m_dfu_pending) {
        clock_set_period(CLOCK_TIMER_INTERVAL);
        return;
    }
#if EPD_IS_LITE
    if (m_lite_shutdown_pending || (m_wakeup_armed && !m_lite_adv_restart)) return;
    m_lite_adv_restart = false;
    uint32_t policy = lite_broadcast_policy();
    bool valid = lite_time_valid();
#else
    uint32_t policy = epd_config_ble_settings().adv_policy;
    bool valid = app_time_valid();
#endif
    /* Reset permits recovery until EPD use or two minutes.
     * Reuse the RTC tick, including after a local clock correction. */
    if (m_boot_discovery && app_uptime_seconds() >= APP_ADV_TIMEOUT_IN_SECONDS)
        m_boot_discovery = false;
    /* A restored date has no time of day. It must never open a midnight slot. */
    uint32_t now = timestamp();
    bool discovering = m_boot_discovery;
    bool open = discovering || policy < ADV_OFF ||
                (valid && adv_policy_open(policy, now));
    if (m_advertising.adv_mode_current == BLE_ADV_MODE_FAST) {
        if (!open) {
            uint32_t err = sd_ble_gap_adv_stop(m_advertising.adv_handle);
            /* A simultaneous connection already stopped the set. */
            if (err != NRF_ERROR_INVALID_STATE) APP_ERROR_CHECK(err);
            m_advertising.adv_mode_current = BLE_ADV_MODE_IDLE;
        }
    } else if (open && m_conn_handle == BLE_CONN_HANDLE_INVALID) {
        advertising_start();
    }

    /* The SoftDevice sends advertisements independently. Boot discovery
     * expires by uptime, so keep its original cadence until it ends. */
    uint32_t ticks = CLOCK_TIMER_INTERVAL;
    if (!discovering && m_conn_handle == BLE_CONN_HANDLE_INVALID &&
        ble_epd_minute_idle(&m_epd, now)) {
        /* Stay within half the watchdog period. Every advertising edge and
         * midnight rollover falls on a local minute boundary. */
        uint32_t seconds = 60U - now % 60U;
        uint32_t limit = WDT_CONFIG_RELOAD_VALUE / 2000U;
        ticks = (seconds < limit ? seconds : limit) * TIMER_TICKS(1000U);
    }
    clock_set_period(ticks);
}

static void advertising_init(void) {
    APP_ERROR_CHECK(epd_advertising_init(&m_advertising, &m_adv_uuid,
                                          EPD_IS_LITE ? APP_ADV_INTERVAL :
                                              epd_config_ble_settings().interval,
                                          0U,
                                          APP_BLE_CONN_CFG_TAG, on_adv_evt));
    /* Only main may restart after disconnect, after evaluating local time. */
    m_advertising.adv_modes_config.ble_adv_on_disconnect_disabled = true;
}

/**@brief Function for initializing the nrf log module.
 * nrf日志模块初始化函数
 *
 * @details 初始化日志系统，使用时间戳作为日志时间源
 */
static void log_init(void) {
    APP_ERROR_CHECK(NRF_LOG_INIT(timestamp));  // 使用timestamp函数作为日志时间源
    NRF_LOG_DEFAULT_BACKENDS_INIT();  // 初始化默认日志后端（RTT等）
#if NRF_LOG_ENABLED
    /* This bypasses the Nordic formatter and proves that the RTT up-buffer is
     * live immediately after a debug build boots. It is compiled out of the
     * normal firmware, where NRF_LOG_ENABLED is 0. */
    SEGGER_RTT_WriteString(0, "[RTT] logger backend initialized\r\n");
#endif
}

/**@brief Function for initializing power management.
 * 电源管理初始化函数
 *
 * @details 初始化电源管理模块，用于低功耗模式切换
 */
static void power_management_init(void) {
    APP_ERROR_CHECK(nrf_pwr_mgmt_init());
}

/**@brief Function for handling the idle state (main loop).
 * 空闲状态处理函数（主循环）
 *
 * @details If there is no pending log operation, then sleep until next the next event occurs.
 * 如果没有挂起的日志操作，则睡眠直到下一个事件发生。
 *
 * 此函数在主循环中持续调用，负责：
 * 1. 定期喂看门狗
 * 2. 处理日志输出
 * 3. 进入低功耗模式
 */
static void idle_state_handle(void) {
    app_feed_wdt();  // 喂看门狗，防止系统复位

#ifdef USE_SYSVIEW
    (void)NRF_LOG_PROCESS();
    // 裸机模式下，如果调用 nrf_pwr_mgmt_run() 进入 WFE 睡眠，CPU 时钟将被关断，
    // 这会导致 Cortex-M 内核的 DWT 周期计数器停止计数，造成 SystemView 时间轴停滞。
    // 因此在性能分析模式下我们跳过睡眠模式，保持 CPU 处于活动状态。
    static uint32_t loop_count = 0;
    if (++loop_count >= 1000000) {
        loop_count = 0;
        SEGGER_SYSVIEW_Mark(1); // 触发主循环空闲事件标记
    }
#else
    if (NRF_LOG_PROCESS() == false) {
#if EPD_FEATURE_LITE_TODO
        /* A tick during the panel wait may already have consumed its wakeup. */
        if (ble_epd_lite_todo_check_ready(&m_epd)) return;
#endif
        nrf_pwr_mgmt_run();  // 进入低功耗模式（等待事件唤醒）
    }
#endif
}

/**
 * @brief WDT events handler.
 * 看门狗事件处理函数
 *
 * @details 当看门狗即将触发复位时调用（通常是因为未及时喂狗）
 *
 * @note The max amount of time we can spend in WDT interrupt is two cycles of 32768[Hz] clock - after that, reset
 * occurs
 * 注意：在看门狗中断中最多只能花费两个32768Hz时钟周期的时间，之后将发生复位
 */
void wdt_event_handler(void) {
    // NOTE: The max amount of time we can spend in WDT interrupt is two cycles of 32768[Hz] clock - after that, reset
    // occurs
    NRF_LOG_ERROR("WDT Rest!\r\n");  // 记录看门狗复位错误
    NRF_LOG_FINAL_FLUSH();           // 刷新日志缓冲区
}

/**@brief Function for application main entry.
 * 应用程序主入口函数
 *
 * @details 执行系统初始化并进入主循环
 *
 * 初始化流程：
 * 1. 日志系统初始化
 * 2. 读取并记录复位原因
 * 3. 看门狗配置和启动
 * 4. 定时器初始化
 * 5. 电源管理初始化
 * 6. BLE协议栈初始化
 * 7. 事件调度器初始化
 * 8. GAP参数初始化
 * 9. GATT初始化 或BLE选项设置
 * 10. 服务初始化（EPD和DFU）
 * 11. 广播初始化
 * 12. 连接参数初始化
 * 13. 启动定时器和广播
 * 14. 根据复位原因刷新显示
 * 15. 进入主循环
 */
int main(void) {
    log_init();  // 初始化日志系统

#ifdef USE_SYSVIEW
    SEGGER_SYSVIEW_Conf();
    SEGGER_SYSVIEW_Start();
    SEGGER_SYSVIEW_NameMarker(1, "Main Loop Idle");
#endif

    // Save reset reason.
    // 保存复位原因
    m_resetreas = NRF_POWER->RESETREAS;  // 读取复位原因寄存器
    NRF_POWER->RESETREAS = m_resetreas;  // 清除复位原因标志
    NRF_LOG_DEBUG("== RESET REASON: %d ===\n", m_resetreas);

    // 看门狗复位且仍低于临界电压：上次已刷过最后一帧并关机，不要再刷屏。
    if (m_resetreas & NRF_POWER_RESETREAS_DOG_MASK) {
        uint16_t voltage_mv = EPD_ReadVoltage();
        if (voltage_mv != 0U && voltage_mv < CRITICAL_BATTERY_SHUTDOWN_MV) {
            NRF_POWER->SYSTEMOFF = 1;
            while (1); // 等待进入低功耗睡眠
        }
    }

    NRF_LOG_DEBUG("init..\n");

    // Configure WDT.
    // 配置看门狗定时器
    // 看门狗用于在系统卡死时自动复位。实际超时 60 秒：
    // sdk_config.h 的 legacy WDT_CONFIG_RELOAD_VALUE=60000 会经
    // integration/nrfx/legacy/apply_old_config.h 覆盖 NRFX_WDT_CONFIG_RELOAD_VALUE=10000，
    // NRF_DRV_WDT_DEAFULT_CONFIG 最终取 60000 ms。修改超时只改 WDT_CONFIG_RELOAD_VALUE 一处，
    // 并用 grep app_feed_wdt 审计最长喂狗间隔。
    nrf_drv_wdt_config_t config = NRF_DRV_WDT_DEAFULT_CONFIG;
    /* Avoid nRF52811 erratum 88 when the CPU enters System ON idle. */
    config.behaviour = NRF_WDT_BEHAVIOUR_RUN_SLEEP;
    APP_ERROR_CHECK(nrf_drv_wdt_init(&config, wdt_event_handler));  // 初始化看门狗
    APP_ERROR_CHECK(nrf_drv_wdt_channel_alloc(&m_wdt_channel_id));  // 分配看门狗通道
    nrf_drv_wdt_enable();  // 启动看门狗

    // 系统初始化序列
    timers_init();            // 初始化定时器模块
    power_management_init();  // 初始化电源管理
    ble_stack_init();         // 初始化BLE协议栈
    scheduler_init();         // 初始化事件调度器
    gap_params_init();        // 初始化GAP参数（设备名称、连接参数等）
    gatt_init();              // 初始化GATT（MTU交换等）
    ble_dfu_buttonless_async_svci_init();  // 初始化无按钮DFU的异步SVCI接口
    services_init();
#if EPD_IS_LITE
    const bool power_on = m_resetreas == 0U;
    const uint32_t restored_date = lite_time_boot(power_on);
    if (restored_date) m_timestamp = restored_date;
    if (power_on) m_epd.config.display_mode = MODE_CALENDAR;
#endif
    // 初始化服务（EPD服务和DFU服务）
    /* ble_epd_init() initializes external SPI Flash while loading config.
     * Mount GUI resources only after that driver is ready, before the first
     * boot display request and before advertising can connect. */
    (void)epd_resources_reload();
    advertising_init();       // 初始化广播
    conn_params_init();       // 初始化连接参数

    NRF_LOG_DEBUG("start..\n");

    // Start execution.
    // 开始执行
    application_timers_start();  // 启动应用程序定时器（时钟定时器）

    advertising_start();  // 开始BLE广播

    NRF_LOG_DEBUG("done.\n");

    // 根据复位原因决定显示内容
    if (m_resetreas & NRF_POWER_RESETREAS_DOG_MASK) {
        // 看门狗复位：保留当前显示模式(用户原本停留在哪个模式就回到哪个),
        // 时间戳沿用 m_timestamp 默认值(2026-01-01)而不是 0,避免出现 1970 日期。
        // 网页会在切换模式或主动断开连接时下发时间。
        NRF_LOG_WARNING("[EPD]: Recovered from watchdog reset, redrawing with default time\n");
        ble_epd_on_timer(&m_epd, timestamp(), true);
    } else {
        // 其他复位原因，使用正常时间戳
        ble_epd_on_timer(&m_epd, timestamp(), true);  // 触发EPD刷新
    }

    // 主循环：永久执行事件调度和空闲处理
    for (;;) {
        ble_epd_process(&m_epd);
#if EPD_IS_LITE
        /* Persist the time anchor after sync/day-rollover throttling. The
         * lite config process (called above) owns lite_nvm_process(). */
        lite_time_process(timestamp(), app_uptime_seconds());
        lite_shutdown_process();
        if (!m_dfu_pending && !m_lite_shutdown_pending)
            ble_epd_idle_process(&m_epd);
#else
        if (!m_dfu_pending)
            ble_epd_idle_process(&m_epd);
#endif
        app_sched_execute();  // 执行调度队列中的事件
#if !EPD_IS_LITE
        /* Main owns synchronous SPI. Keep the chip awake across upload
         * packets, but never between idle cycles just for a BLE connection. */
        if (!resource_protocol_entered() && !resource_transfer_busy())
            (void)fm25q04b_sleep();
        /* A critical-battery display worker can claim System OFF first. */
        app_process_reset();
#endif
        if (ble_epd_take_offline_request(&m_epd)) disconnect_for_run();
        advertising_process();
        idle_state_handle();  // 处理空闲状态（喂狗、日志处理、进入低功耗）
    }
}

#if !defined(NRF_STRERROR_ENABLED) || NRF_STRERROR_ENABLED == 0
char const * nrf_strerror_get(uint32_t code) {
    (void)code;
    return "";
}
char const * nrf_strerror_find(uint32_t code) {
    (void)code;
    return NULL;
}
#endif
