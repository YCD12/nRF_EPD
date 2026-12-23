/**
 * EPD驱动程序实现文件
 *
 * 实现电子墨水屏的底层驱动功能,包括GPIO、SPI、电压检测等
 */
#include "EPD_driver.h"

#include <stddef.h>
#include <string.h>

#include "app_error.h"
#include "app_timer.h"
#include "nrf_drv_spi.h"
#include "nrf_gpio.h"
#include "nrf_log.h"
#include "nrf_soc.h"
#include "main.h"
#include "epd_features.h"
#include "nrf_pwr_mgmt.h"

#define BUFFER_SIZE 128  // 缓冲区大小(用于填充显存)

/* The first seven entries follow the signal order in epd_config_t. EN is
 * kept separate when releasing signals because it must hold panel power off. */
enum {
    PANEL_MOSI, PANEL_SCLK, PANEL_CS, PANEL_DC, PANEL_RST, PANEL_BUSY, PANEL_BS,
    PANEL_LED, PANEL_EN, PANEL_PIN_COUNT
};
static uint8_t s_panel_pins[PANEL_PIN_COUNT] = {
    5, 8, 9, 10, 11, 12, 13, 0xFF, 0xFF
};

/* Share pin lookup and OUTCLR/OUTSET writes under GCC LTO. Keep constant
 * levels separate so the command/data path has no level branch. */
#if defined(__GNUC__) && !defined(__clang__) && !defined(__CC_ARM)
#define PANEL_IO __attribute__((noinline, noclone))
#else
#define PANEL_IO
#endif

static PANEL_IO void panel_low(unsigned signal)
{
    digitalWrite(s_panel_pins[signal], LOW);
}

static PANEL_IO void panel_high(unsigned signal)
{
    digitalWrite(s_panel_pins[signal], HIGH);
}

static PANEL_IO void panel_write(unsigned signal, uint32_t value)
{
    digitalWrite(s_panel_pins[signal], value);
}

#define SPI_INSTANCE 0                                               /**< SPI 实例索引 */
static const nrf_drv_spi_t spi = NRF_DRV_SPI_INSTANCE(SPI_INSTANCE); /**< SPI 实例 */

/* EPD SPI 时钟：nRF52811 的 SPIM0/1 最高 8 MHz，而旧 nrf_drv_spi 默认是
 * 4 MHz。800x480 BWR 全帧要写 2 层图像（约 96 KB），8 MHz 可把这段总线
 * 时间从约 192 ms 降到约 96 ms（局部窗口按比例减少），Flash/RAM 不增加。
 * UC8179 支持更高的 SCK，但写/读共用同一路 SPI，8 MHz 下仍需在真机上
 * 确认排线信号完整性（尤其半双工读温度）。如需回退，在编译选项中定义
 * -DEPD_SPI_FREQUENCY=NRF_DRV_SPI_FREQ_4M，不要直接改默认宏。 */
#ifndef EPD_SPI_FREQUENCY
#define EPD_SPI_FREQUENCY NRF_DRV_SPI_FREQ_8M
#endif

// 根据不同的芯片型号定义SPI寄存器访问方式
#define HAL_SPI_INSTANCE spi.u.spi.p_reg

// 类Arduino风格的函数封装
/**
 * 设置GPIO引脚模式
 *
 * @param pin GPIO引脚号
 * @param mode 引脚模式(INPUT/OUTPUT/INPUT_PULLUP/INPUT_PULLDOWN/DEFAULT)
 */
void pinMode(uint32_t pin, uint32_t mode) {
    if (!nrf_gpio_pin_present_check(pin)) return;
    switch (mode) {
        case INPUT:  // 输入模式(无上下拉)
            nrf_gpio_cfg_input(pin, NRF_GPIO_PIN_NOPULL);
            break;
        case INPUT_PULLUP:  // 输入上拉模式
            nrf_gpio_cfg_input(pin, NRF_GPIO_PIN_PULLUP);
            break;
        case INPUT_PULLDOWN:  // 输入下拉模式
            nrf_gpio_cfg_input(pin, NRF_GPIO_PIN_PULLDOWN);
            break;
        case OUTPUT:  // 输出模式
            nrf_gpio_cfg_output(pin);
            break;
        case DEFAULT:  // 默认模式(断开连接)
        default:
            nrf_gpio_cfg_default(pin);
            break;
    }
}

// GPIO相关函数
static uint16_t m_driver_refs = 0;  // 驱动引用计数(用于支持多次初始化/反初始化)
static bool m_rgb_manual;
static struct {
    uint32_t started;
    uint16_t seconds;
} m_light;

static bool epd_wait_event(volatile uint32_t *event);

/* Main only. Stop automatic restarts before STOP, then let EasyDMA finish
 * before reusing the sequence or releasing GPIO. Force disable on timeout. */
static void epd_rgb_stop_pwm(void)
{
    if (!NRF_PWM0->ENABLE) return;
    NRF_PWM0->SHORTS = 0;
    NRF_PWM0->TASKS_STOP = 1;
    (void)epd_wait_event(&NRF_PWM0->EVENTS_STOPPED);
    NRF_PWM0->ENABLE = 0;
}

static bool epd_rgb_pins_available(const epd_config_t *cfg)
{
    if (cfg->led_pin != EPD_BOARD_RGB_BLUE_PIN) return false;
    const uint8_t *pins = (const uint8_t *)cfg;
    for (unsigned i = 0; i <= offsetof(epd_config_t, en_pin); ++i) {
        if (i == offsetof(epd_config_t, model_id) || i == offsetof(epd_config_t, led_pin)) continue;
        if (pins[i] - EPD_BOARD_RGB_FIRST_PIN <= EPD_BOARD_RGB_BLUE_PIN - EPD_BOARD_RGB_FIRST_PIN)
            return false;
    }
    return true;
}

static bool EPD_LED_SetRGB(const epd_config_t *cfg, uint8_t channels)
{
    if (channels > EPD_BOARD_RGB_CHANNELS || !epd_rgb_pins_available(cfg)) return false;
    epd_rgb_stop_pwm();
    NRF_P0->OUTSET = (EPD_BOARD_RGB_CHANNELS ^ channels) << EPD_BOARD_RGB_FIRST_PIN;
    NRF_P0->OUTCLR = (uint32_t)channels << EPD_BOARD_RGB_FIRST_PIN;
    if (!m_rgb_manual) {
        for (unsigned pin = EPD_BOARD_RGB_FIRST_PIN; pin <= EPD_BOARD_RGB_BLUE_PIN; ++pin)
            nrf_gpio_cfg_output(pin);
        m_rgb_manual = true;
    }
    return true;
}

static bool EPD_LED_SetPWM(const epd_config_t *cfg, const uint8_t *rgb, bool breathe)
{
    /* EasyDMA reads four halfwords per step. Rising edge = active low. */
    static volatile uint16_t steps[64][4];
    if (!EPD_LED_SetRGB(cfg, 0)) return false;
    unsigned count = breathe ? 64 : 1;
    for (unsigned c = 0; c < 3; ++c) {
        NRF_PWM0->PSEL.OUT[c] = EPD_BOARD_RGB_FIRST_PIN + c;
        for (unsigned i = 0; i < count; ++i) {
            unsigned level = i <= 32 ? 32 - i : i - 32;
            steps[i][c] = (rgb[c] * level * level) >> 10;
        }
    }
    NRF_PWM0->PRESCALER = PWM_PRESCALER_PRESCALER_DIV_16;
    NRF_PWM0->COUNTERTOP = 255;
    NRF_PWM0->DECODER = PWM_DECODER_LOAD_Individual;
    /* One pass through SEQ1, repeating every ~3 s in breathing mode. */
    NRF_PWM0->SEQ[1].PTR = (uintptr_t)steps;
    NRF_PWM0->SEQ[1].CNT = count * 4;
    NRF_PWM0->SEQ[1].REFRESH = 183;
    NRF_PWM0->LOOP = 1;
    NRF_PWM0->SHORTS = PWM_SHORTS_LOOPSDONE_SEQSTART1_Msk;
    NRF_PWM0->ENABLE = 1;
    NRF_PWM0->EVENTS_STOPPED = 0;
    NRF_PWM0->TASKS_SEQSTART[1] = 1;
    return true;
}

void EPD_LED_ReleaseRGB(void)
{
    m_light.seconds = 0;
    if (!m_rgb_manual) return;
    epd_rgb_stop_pwm();
    NRF_P0->OUTSET = EPD_BOARD_RGB_CHANNELS << EPD_BOARD_RGB_FIRST_PIN;
    for (unsigned pin = EPD_BOARD_RGB_FIRST_PIN; pin <= EPD_BOARD_RGB_BLUE_PIN; ++pin)
        nrf_gpio_cfg_default(pin);
    m_rgb_manual = false;
}

bool EPD_LED_Set(const epd_config_t *cfg, uint8_t mode, const uint8_t *rgb, uint16_t seconds)
{
    if (mode > 9U) return false;
    if (mode >= 8U && !(rgb[0] | rgb[1] | rgb[2])) mode = 0;
    /* Explicit OFF, including the web timer fallback, must not reclaim
     * GPIO after a device timeout or suppress later battery alerts. */
    if (!mode) {
        if (!epd_rgb_pins_available(cfg)) return false;
        EPD_LED_ReleaseRGB();
        return true;
    }
    bool ok = mode < 8U ? EPD_LED_SetRGB(cfg, mode) : EPD_LED_SetPWM(cfg, rgb, mode == 9U);
    if (!ok) return false;
    m_light.seconds = seconds;
    if (m_light.seconds) m_light.started = app_uptime_seconds();
    return true;
}

void EPD_LED_Process(void)
{
    if (m_light.seconds && app_uptime_seconds() - m_light.started >= m_light.seconds)
        EPD_LED_ReleaseRGB();
}

/**
 * 加载EPD的GPIO配置
 *
 * @param cfg EPD配置结构体指针
 *
 * 从配置结构体中加载所有GPIO引脚定义
 */
void EPD_GPIO_Load(epd_config_t* cfg) {
    if (cfg == NULL) return;
    if (m_rgb_manual && !epd_rgb_pins_available(cfg)) EPD_LED_ReleaseRGB();
    if (s_panel_pins[PANEL_EN] != cfg->en_pin) pinMode(s_panel_pins[PANEL_EN], DEFAULT);

    memcpy(s_panel_pins, cfg, offsetof(epd_config_t, model_id));
    s_panel_pins[PANEL_LED] = cfg->led_pin;
    s_panel_pins[PANEL_EN] = cfg->en_pin;
    if (!m_driver_refs && s_panel_pins[PANEL_EN] != 0xFFU) {
        panel_low(PANEL_EN);
        pinMode(s_panel_pins[PANEL_EN], OUTPUT);
    }
}

/**
 * 初始化EPD的GPIO和SPI
 *
 * 配置所有必需的GPIO引脚和SPI接口
 *
 * 使用引用计数机制,支持多次调用而不重复初始化
 */
void EPD_GPIO_Init(void) {
    if (m_driver_refs++ > 0) return;  // 如果已初始化则直接返回

    // 配置基本GPIO引脚
    pinMode(s_panel_pins[PANEL_DC], OUTPUT);  // 数据/命令选择引脚设为输出
    pinMode(s_panel_pins[PANEL_RST], OUTPUT);  // 复位引脚设为输出
    pinMode(s_panel_pins[PANEL_BUSY], INPUT);  // 忙状态引脚设为输入

    // 配置SPI接口
    nrf_drv_spi_config_t spi_config = NRF_DRV_SPI_DEFAULT_CONFIG;
    spi_config.sck_pin = s_panel_pins[PANEL_SCLK];  // SPI时钟引脚
    spi_config.mosi_pin = s_panel_pins[PANEL_MOSI];  // SPI数据输出引脚
    spi_config.ss_pin = s_panel_pins[PANEL_CS];  // SPI片选引脚
    spi_config.frequency = EPD_SPI_FREQUENCY;  // 默认 8 MHz（见文件上方说明）
    APP_ERROR_CHECK(nrf_drv_spi_init(&spi, &spi_config, NULL, NULL));

    // 配置可选的BS引脚
    if (s_panel_pins[PANEL_BS] != 0xFF) {
        pinMode(s_panel_pins[PANEL_BS], OUTPUT);
        panel_low(PANEL_BS);  // 设置为低电平
    }
    // 配置可选的使能引脚
    if (s_panel_pins[PANEL_EN] != 0xFF) {
        pinMode(s_panel_pins[PANEL_EN], OUTPUT);
        panel_high(PANEL_EN);  // 设置为高电平(使能)
        delay(50);  // 等待电压轨稳定
    }

    // 设置初始状态
    panel_low(PANEL_DC);  // DC引脚设为低电平
    panel_high(PANEL_RST);  // RST引脚设为高电平(未复位)

    // 配置LED引脚(如果存在)
    if (!m_rgb_manual && s_panel_pins[PANEL_LED] != 0xFF) {
        // 在配置为输出前先设为高电平(LED熄灭),防止短暂闪烁
        nrf_gpio_pin_set(s_panel_pins[PANEL_LED]);
        nrf_gpio_cfg_output(s_panel_pins[PANEL_LED]);
    }
}

void EPD_GPIO_Ensure(void) /* refs==0 时才 Init */
{
    if (m_driver_refs == 0) {
        EPD_GPIO_Init();
    }
}

/**
 * 反初始化EPD的GPIO和SPI
 *
 * 关闭SPI、复位所有GPIO引脚状态
 *
 * 使用引用计数机制,只有在所有引用都释放后才真正反初始化
 */
void EPD_GPIO_Uninit(void) {
    if (m_driver_refs == 0U) return;
    if (--m_driver_refs > 0U) return;  // 如果还有其他引用则直接返回

    EPD_LED_OFF();  // 关闭LED

    nrf_drv_spi_uninit(&spi);  // 反初始化SPI

    // 将所有控制引脚设为低电平
    panel_low(PANEL_DC);
    panel_low(PANEL_CS);
    panel_low(PANEL_RST);
    if (s_panel_pins[PANEL_EN] != 0xFF) panel_low(PANEL_EN);

    // 恢复信号引脚为默认状态(断开连接)，保持 EN 低电平关断电源
    for (unsigned i = PANEL_MOSI; i < PANEL_EN; ++i) {
        if (i == PANEL_LED && m_rgb_manual) continue;
        pinMode(s_panel_pins[i], DEFAULT);
    }
    if (s_panel_pins[PANEL_EN] != 0xFFU) pinMode(s_panel_pins[PANEL_EN], OUTPUT);
}

/* The display uses a single bidirectional SPI data pin. Switch it only
 * when changing direction; data buffers must be in RAM for EasyDMA. */
static void epd_spi_select_direction(nrf_gpio_pin_dir_t direction)
{
    uint8_t pin = s_panel_pins[PANEL_MOSI];
    if (nrf_gpio_pin_dir_get(pin) == direction) return;
    bool write = direction == NRF_GPIO_PIN_DIR_OUTPUT;
    pinMode(pin, write ? OUTPUT : INPUT);
    nrf_spi_pins_set(HAL_SPI_INSTANCE, s_panel_pins[PANEL_SCLK],
                     write ? pin : NRF_SPI_PIN_NOT_CONNECTED,
                     write ? NRF_SPI_PIN_NOT_CONNECTED : pin);
}

/* Do not send the rest of a partial command or refresh a damaged frame.
 * The next panel operation clears the latch before reinitializing. */
static volatile bool m_panel_spi_failed;

static void panel_spi_transfer(uint8_t *tx, uint8_t tx_len, uint8_t *rx, uint8_t rx_len)
{
    if (m_panel_spi_failed) return;
    if (nrf_drv_spi_transfer(&spi, tx, tx_len, rx, rx_len) != NRF_SUCCESS) {
        m_panel_spi_failed = true;
        EPD_PanelBusyErrorSet();
        EPD_RequestBusyAbort();
    }
}

void EPD_SPI_Write(uint8_t *value, uint8_t len)
{
    epd_spi_select_direction(NRF_GPIO_PIN_DIR_OUTPUT);
    panel_spi_transfer(value, len, NULL, 0);
}

void EPD_SPI_Read(uint8_t *value, uint8_t len)
{
    epd_spi_select_direction(NRF_GPIO_PIN_DIR_INPUT);
    panel_spi_transfer(NULL, 0, value, len);
}

// EPD基础操作函数
/**
 * 写入命令到EPD
 *
 * @param cmd 命令字节
 *
 * DC引脚拉低表示传输的是命令
 */
void EPD_WriteCmd(uint8_t cmd) {
    panel_low(PANEL_DC);  // DC=LOW: 命令模式
    EPD_SPI_Write(&cmd, 1);
}

/**
 * 写入数据到EPD
 *
 * @param value 数据指针
 * @param len 数据长度
 *
 * DC引脚拉高表示传输的是数据
 */
void EPD_WriteData(uint8_t* value, uint8_t len) {
    panel_high(PANEL_DC);  // DC=HIGH: 数据模式
    EPD_SPI_Write(value, len);
}

/**
 * 从EPD读取数据
 *
 * @param value 存储读取数据的缓冲区
 * @param len 要读取的数据长度
 */
void EPD_ReadData(uint8_t* value, uint8_t len) {
    panel_high(PANEL_DC);  // DC=HIGH: 数据模式
    EPD_SPI_Read(value, len);
}

/**
 * 写入单字节数据到EPD
 *
 * @param value 要写入的字节
 */
void EPD_WriteByte(uint8_t value) {
    EPD_WriteData(&value, 1);
}

/**
 * 从EPD读取单字节数据
 *
 * @return 读取到的字节
 */
uint8_t EPD_ReadByte(void) {
    uint8_t value = 0;
    EPD_ReadData(&value, 1);
    return value;
}

/**
 * 填充EPD显存
 *
 * @param cmd 要发送的命令
 * @param value 填充值
 * @param len 填充长度
 *
 * 使用缓冲区分块填充,提高效率
 */
void EPD_FillRAM(uint8_t cmd, uint8_t value, uint32_t len) {
    uint8_t buffer[BUFFER_SIZE];
    // 预填充缓冲区
    for (uint8_t i = 0; i < BUFFER_SIZE; i++) buffer[i] = value;

    EPD_WriteCmd(cmd);  // 发送命令
    uint16_t remaining = len;
    // 分块发送数据
    while (remaining > 0) {
        uint16_t chunk_size = (remaining > BUFFER_SIZE) ? BUFFER_SIZE : remaining;
        EPD_WriteData(buffer, chunk_size);
        remaining -= chunk_size;
    }
}

/**
 * 复位EPD
 *
 * @param value 复位引脚的初始电平
 * @param duration 每个状态持续时间(毫秒)
 *
 * 执行标准的复位时序: 初始电平 -> 反转 -> 初始电平
 */
void EPD_Reset(uint32_t value, uint16_t duration) {
    panel_write(PANEL_RST, value);
    delay(duration);
    panel_write(PANEL_RST, (value == LOW) ? HIGH : LOW);  // 反转电平
    delay(duration);
    panel_write(PANEL_RST, value);
    delay(duration);
}

/**
 * 等待EPD忙状态结束
 *
 * @param value 忙状态时 BUSY 引脚的电平（本板 BUSY 低电平=忙）
 * @param timeout 超时时间(毫秒)
 *
 * lite 主上下文用短周期 RTC 唤醒，并在两次检查之间睡眠；full 或不能
 * 安全睡眠的上下文保留 1 ms 轮询。两条路径均每 500 ms 喂狗。
 */
static volatile bool m_busy_abort;

void EPD_RequestBusyAbort(void) /* 传图打断 WaitBusy */
{
    m_busy_abort = true;
}

void EPD_ClearBusyAbort(void)
{
    m_busy_abort = false;
}

bool EPD_BusyAbortRequested(void)
{
    return m_busy_abort;
}

/* 面板驱动 BUSY 超时标志（全局，历史语义）。
 * 具体驱动（如 UC8179）在 WaitBusy 超时时置位；服务层在初始化/刷新前后
 * 清理并查询。面板实例尚未创建（睡眠后）时同样可读写，避免服务层依赖
 * 具体驱动头文件；驱动的 busy_error 虚表项也读取同一标志，语义等价。 */
static volatile bool m_panel_busy_error;

void EPD_PanelBusyErrorSet(void)
{
    m_panel_busy_error = true;
}

void EPD_PanelBusyErrorClear(void)
{
    m_panel_spi_failed = false;
    m_panel_busy_error = false;
}

bool EPD_PanelBusyError(void)
{
    return m_panel_busy_error;
}

APP_TIMER_DEF(m_busy_poll_timer);
static bool m_busy_poll_created;
static bool m_busy_poll_unavailable;

static void epd_busy_poll_timeout(void *context)
{
    (void)context; /* IRQ wakeup only: never run panel/scheduler work here. */
}

static bool epd_wait_start(void)
{
#ifdef USE_SYSVIEW
    /* Match main's profiling mode: sleep stops DWT's cycle counter. */
    return false;
#endif
    /* Do not sleep inside an ISR/critical region, or with deferred timer
     * callbacks. Arm before the next BUSY check; a periodic wake also bounds
     * the check-to-sleep race, timeout and cancellation latency to 10 ms. */
    if (m_busy_poll_unavailable || __get_IPSR() || __get_PRIMASK() ||
        __get_BASEPRI() || __get_FAULTMASK() || APP_TIMER_CONFIG_USE_SCHEDULER) return false;
    if (!m_busy_poll_created) {
        if (app_timer_create(&m_busy_poll_timer, APP_TIMER_MODE_REPEATED,
                             epd_busy_poll_timeout) != NRF_SUCCESS) return false;
        m_busy_poll_created = true;
    }
    if (app_timer_start(m_busy_poll_timer, APP_TIMER_TICKS(10), NULL) == NRF_SUCCESS) return true;
    /* app_timer2 can set end_val before failing to enqueue START. Retire it
     * and latch polling fallback, rather than trusting a later false-success
     * START or reusing a timer whose queue membership is uncertain. */
    (void)app_timer_stop(m_busy_poll_timer);
    m_busy_poll_unavailable = true;
    return false;
}

static void epd_wait_stop(void)
{
    if (app_timer_stop(m_busy_poll_timer) != NRF_SUCCESS)
        m_busy_poll_unavailable = true;
}

/* Main runs these waits sequentially with BUSY. Keep short reset pulses on
 * the SDK loop. A BLE wake or image cancellation must not shorten settling. */
void EPD_DelayMs(uint32_t ms)
{
    if (ms < 50U || ms > 200U || !epd_wait_start()) {
        nrf_delay_ms(ms);
        return;
    }
    const uint32_t hz = APP_TIMER_CLOCK_FREQ / (APP_TIMER_CONFIG_RTC_FREQUENCY + 1U);
    /* Round up and allow for the first, possibly incomplete RTC tick. */
    uint32_t ticks = (ms * hz + 999U) / 1000U + 1U;
    uint32_t start = app_timer_cnt_get();
    while (app_timer_cnt_diff_compute(app_timer_cnt_get(), start) < ticks)
        nrf_pwr_mgmt_run();
    epd_wait_stop();
}

bool EPD_WaitBusy(uint32_t value, uint16_t timeout) {
    /* Multiply before dividing: APP_TIMER_CLOCK_FREQ/(prescaler+1) is 16384
     * ticks/s, so 16 ticks/ms would truncate 16.384 and shorten every timeout
     * by 2.34 % (1000 ms -> 976.6 ms, 30 s -> 29.3 s). The 32-bit product is
     * safe for every uint16_t timeout because 65535 * 16384 < 2^32. */
    const uint32_t ticks_per_second = APP_TIMER_CLOCK_FREQ / (APP_TIMER_CONFIG_RTC_FREQUENCY + 1);

    NRF_LOG_DEBUG("[EPD]: check busy\n");
    if (m_busy_abort) {
        return false;
    }
    if (digitalRead(s_panel_pins[PANEL_BUSY]) != value) {
        NRF_LOG_DEBUG("[EPD]: busy release\n");
        return true;
    }

    uint32_t start_ticks    = app_timer_cnt_get();
    uint32_t last_wdt_ticks = start_ticks;
    uint32_t timeout_ticks  = ((uint32_t)timeout * ticks_per_second) / 1000UL;
    const uint32_t wdt_feed_ticks = (500UL * ticks_per_second) / 1000UL;
    bool sleeping = epd_wait_start();
    bool released = true;

    while (digitalRead(s_panel_pins[PANEL_BUSY]) == value) {
        if (m_busy_abort) {
            NRF_LOG_INFO("[EPD]: busy wait aborted for picture transfer\n");
            released = false;
            break;
        }
        if (sleeping) nrf_pwr_mgmt_run();
        else nrf_delay_ms(1);

        uint32_t now_ticks = app_timer_cnt_get();
        if (app_timer_cnt_diff_compute(now_ticks, start_ticks) >= timeout_ticks) {
            if (digitalRead(s_panel_pins[PANEL_BUSY]) != value) {
                break;  // BUSY 在最后一次 delay 期间释放，非真超时
            }
            NRF_LOG_WARNING("[EPD]: busy timeout!\n");
            released = false;
            break;
        }
        if (app_timer_cnt_diff_compute(now_ticks, last_wdt_ticks) >= wdt_feed_ticks) {
            app_feed_wdt();
            last_wdt_ticks = now_ticks;
        }
    }

    if (sleeping) epd_wait_stop();
    /* RESET_TRANSFER wins even when BUSY released in the same wakeup. */
    if (!released || m_busy_abort) return false;
    NRF_LOG_DEBUG("[EPD]: busy release\n");
    return true;
}

/*
 * LED控制(低电平有效: LOW=点亮, HIGH=熄灭)
 *
 * LED行为说明:
 * 手动控制期间保留灯色并暂停自动提示。断连或睡眠时释放三路 GPIO。
 */

/**
 * 点亮LED
 *
 * 保留给显式/手动LED控制使用。正常刷新路径保持LED熄灭。
 */
void EPD_LED_ON(void) {
    if (!m_rgb_manual && s_panel_pins[PANEL_LED] != 0xFF) panel_low(PANEL_LED);
}

/**
 * 熄灭LED
 *
 * 刷新路径防御性调用此函数以保持LED熄灭。
 */
void EPD_LED_OFF(void) {
    if (!m_rgb_manual && s_panel_pins[PANEL_LED] != 0xFF) panel_high(PANEL_LED);
}

/**
 * LED闪烁一次
 *
 * 用于 Full 连接提示，以及低电量保持时每 30 秒闪一次。
 *
 * 闪烁时序: 点亮100ms -> 熄灭100ms -> 恢复默认状态
 */
void EPD_LED_BLINK(void) {
    if (!m_rgb_manual && s_panel_pins[PANEL_LED] != 0xFF) {
        pinMode(s_panel_pins[PANEL_LED], OUTPUT);  // 配置为输出
        panel_low(PANEL_LED);  // 点亮
        delay(100);
        panel_high(PANEL_LED);  // 熄灭
        delay(100);
        pinMode(s_panel_pins[PANEL_LED], DEFAULT);  // 恢复默认状态
    }
}

/**
 * 读取VDD电压
 *
 * @return 电压值(单位:毫伏)
 *
 * 使用ADC测量VDD电压,根据不同芯片型号使用不同的ADC外设
 *
 * S112芯片: 使用SAADC(逐次逼近型ADC)
 * - 分辨率: 10位
 * - 增益: 1/6
 * - 参考电压: 内部0.6V
 *
 * 其他芯片: 使用传统ADC
 * - 分辨率: 10位
 * - 输入: VDD的1/3分压
 * - 参考电压: VBG(1.2V)
 */
/* Also used before app_timer is initialized at boot. Bound the wait with a
 * microsecond delay rather than depending on an RTC that may not be running. */
static bool epd_wait_event(volatile uint32_t *event) {
    for (uint32_t remaining = 5000U; remaining != 0U; --remaining) {
        if (*event) return true;
        nrf_delay_us(1);
    }
    return *event != 0U;
}

uint16_t EPD_ReadVoltage(void) {
    /* SAADC and its EasyDMA buffer belong exclusively to main context. */
    if (__get_IPSR() != 0U) return 0U;
    // 使用SAADC
    volatile int16_t value = 0;
    bool sampled = false;
    // 设置10位分辨率
    NRF_SAADC->RESOLUTION = SAADC_RESOLUTION_VAL_10bit;
    // 使能SAADC
    NRF_SAADC->ENABLE = (SAADC_ENABLE_ENABLE_Enabled << SAADC_ENABLE_ENABLE_Pos);
    // 配置通道0
    NRF_SAADC->CH[0].CONFIG =
        ((SAADC_CH_CONFIG_RESP_Bypass << SAADC_CH_CONFIG_RESP_Pos) & SAADC_CH_CONFIG_RESP_Msk) |  // 正端旁路
        ((SAADC_CH_CONFIG_RESP_Bypass << SAADC_CH_CONFIG_RESN_Pos) & SAADC_CH_CONFIG_RESN_Msk) |  // 负端旁路
        ((SAADC_CH_CONFIG_GAIN_Gain1_6 << SAADC_CH_CONFIG_GAIN_Pos) & SAADC_CH_CONFIG_GAIN_Msk) |  // 增益1/6
        ((SAADC_CH_CONFIG_REFSEL_Internal << SAADC_CH_CONFIG_REFSEL_Pos) & SAADC_CH_CONFIG_REFSEL_Msk) |  // 内部参考电压
        ((SAADC_CH_CONFIG_TACQ_3us << SAADC_CH_CONFIG_TACQ_Pos) & SAADC_CH_CONFIG_TACQ_Msk) |  // 采集时间3us
        ((SAADC_CH_CONFIG_MODE_SE << SAADC_CH_CONFIG_MODE_Pos) & SAADC_CH_CONFIG_MODE_Msk);  // 单端模式
    NRF_SAADC->CH[0].PSELN = SAADC_CH_PSELN_PSELN_NC;  // 负端未连接
    NRF_SAADC->CH[0].PSELP = SAADC_CH_PSELP_PSELP_VDD;  // 正端连接VDD
    NRF_SAADC->RESULT.PTR = (uint32_t)&value;  // 结果存储地址
    NRF_SAADC->RESULT.MAXCNT = 1;  // 最大采样数
    NRF_SAADC->EVENTS_STARTED = 0U;
    NRF_SAADC->EVENTS_END = 0U;
    NRF_SAADC->EVENTS_STOPPED = 0U;
    NRF_SAADC->TASKS_START = 0x01UL;  // 启动ADC
    if (epd_wait_event(&NRF_SAADC->EVENTS_STARTED)) {
        NRF_SAADC->TASKS_SAMPLE = 0x01UL;  // 开始采样
        sampled = epd_wait_event(&NRF_SAADC->EVENTS_END);
    }
    NRF_SAADC->TASKS_STOP = 0x01UL;  // 停止ADC
    bool stopped = epd_wait_event(&NRF_SAADC->EVENTS_STOPPED);
    NRF_SAADC->ENABLE = (SAADC_ENABLE_ENABLE_Disabled << SAADC_ENABLE_ENABLE_Pos);  // 禁用SAADC
    NRF_SAADC->EVENTS_STARTED = 0U;
    NRF_SAADC->EVENTS_END = 0U;
    NRF_SAADC->EVENTS_STOPPED = 0U;
    if (!sampled || !stopped || value <= 0) return 0U;
    NRF_LOG_DEBUG("ADC value: %d\n", value);
    // 返回电压值(单位:毫伏)
    // 原公式: (value * 3.6V) / 1024 返回伏特
    // 新公式: (value * 3600mV) / 1024 返回毫伏
    return (uint16_t)((value * 3600) / 1024);
}

// 电压缓存由服务层（刷新/通知路径）负责，驱动层不再保留静态缓存：
// ADC 失败时返回 0，避免用旧电压误判临界电量。
/**
 * 读取电压（兼容旧接口名）
 *
 * @return 电压值(单位:毫伏)，0 表示 ADC 超时/无效
 *
 * 服务层在每次屏幕刷新时调用本接口并自行保存最近一次有效电压；
 * 驱动层不缓存，保证 0 的"不可用"语义不会被旧值掩盖。
 */
uint16_t EPD_ReadVoltageAndCache(void) {
    return EPD_ReadVoltage();
}
