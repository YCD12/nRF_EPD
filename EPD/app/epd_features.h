/**
 * @file epd_features.h
 * @brief 产品 profile 与能力开关的唯一入口。
 *
 * 规则（见 docs/lite-implementation-plan-20261111.md §5）：
 * - 构建系统二选一传入 EPD_PROFILE_FULL=1 或 EPD_PROFILE_LITE=1；
 *   未传入时（主机测试/历史构建）按 full 处理，保持原行为。
 * - 业务代码只通过 EPD_FEATURE_* 判断功能是否编译，不直接判断 PROFILE。
 * - 能力位只描述当前构建实际提供的能力；未实现的能力不得在发布构建中置位。
 */
#ifndef EPD_FEATURES_H
#define EPD_FEATURES_H

#include <stdint.h>

/* Keep hot fields near the base of each object instead of a distant LTO
 * section anchor. The nRF52 linker collects .bss.* into zero-initialized RAM. */
#if defined(__arm__) && defined(__GNUC__) && !defined(__ARMCC_VERSION)
#define EPD_BSS_SECTION(name) __attribute__((section(".bss." #name)))
#else
#define EPD_BSS_SECTION(name)
#endif

#if defined(EPD_PROFILE_FULL) && defined(EPD_PROFILE_LITE)
#error "EPD_PROFILE_FULL and EPD_PROFILE_LITE are mutually exclusive"
#endif

#ifndef EPD_PROFILE_LITE
#define EPD_PROFILE_FULL 1
#endif

#if defined(EPD_PROFILE_LITE)
#define EPD_IS_LITE 1
#define EPD_PROFILE_NAME "lite"
#else
#define EPD_IS_LITE 0
#define EPD_PROFILE_NAME "full"
#endif

/* ------------------------------------------------------------------------- */
/* 功能开关：full 保持现状，lite 目标范围按产品决策 D1-D7。                  */
/* ------------------------------------------------------------------------- */
#if defined(EPD_PROFILE_SSD1619_420) && EPD_IS_LITE
#define EPD_FEATURE_LITE_PERSONAL 1
#else
#define EPD_FEATURE_LITE_PERSONAL 0
#endif
#define EPD_FEATURE_LITE_TODO EPD_IS_LITE
#define EPD_FEATURE_LITE_ANNOTATIONS EPD_IS_LITE

#if EPD_IS_LITE
#define EPD_FEATURE_CALENDAR            1
#define EPD_FEATURE_IMAGE               1
#define EPD_FEATURE_DFU                 1
#define EPD_FEATURE_CLOCK_MODES         0
#define EPD_FEATURE_TODO                0
#define EPD_FEATURE_ANNOTATIONS         0
#define EPD_FEATURE_EXTERNAL_RESOURCES  0
#define EPD_FEATURE_PARTIAL_REFRESH     0
#define EPD_FEATURE_EXTERNAL_FLASH      0
#define EPD_FEATURE_INTERNAL_STORAGE    1
#define EPD_FEATURE_HOLIDAY_TABLE       1
#define EPD_FEATURE_BROADCAST_CONFIG    1
#define EPD_FEATURE_TIME_STATUS         1
#define EPD_FEATURE_LEGACY_COMMANDS     1
#define EPD_FEATURE_IDLE_DISCONNECT    1
#else
#define EPD_FEATURE_CALENDAR            1
#define EPD_FEATURE_IMAGE               1
#define EPD_FEATURE_DFU                 1
#define EPD_FEATURE_CLOCK_MODES         1
#define EPD_FEATURE_TODO                1
#define EPD_FEATURE_ANNOTATIONS         1
#define EPD_FEATURE_EXTERNAL_RESOURCES  1
#define EPD_FEATURE_PARTIAL_REFRESH     1
#define EPD_FEATURE_EXTERNAL_FLASH      1
#define EPD_FEATURE_INTERNAL_STORAGE    0
#define EPD_FEATURE_HOLIDAY_TABLE       0
#define EPD_FEATURE_BROADCAST_CONFIG    1
#define EPD_FEATURE_TIME_STATUS         0
#define EPD_FEATURE_LEGACY_COMMANDS     0
#define EPD_FEATURE_IDLE_DISCONNECT    1
#endif

/* ------------------------------------------------------------------------- */
/* 版本特征 0x0003：APP_VERSION, PROTO_GEN, CAP_LO, CAP_HI。                   */
/* ------------------------------------------------------------------------- */
#define EPD_FW_PROTO_GEN 1U

/* 版本特征 0x0003：前四字节兼容旧版，之后是型号 ID 和扩展能力。 */
#define EPD_VERSION_CHAR_LEN 10U
/* Bump for each firmware release, independently of BLE and Nordic DFU versions. */
#define EPD_FIRMWARE_REVISION 1U
#define EPD_CAP_EXT_RGB_LED (1U << 0)
#define EPD_CAP_EXT_RGB_PWM (1U << 1)
#define EPD_CAP_EXT_ADV_SCHEDULE (1U << 3)
#define EPD_CAP_EXT_CLOCK_ID (1U << 7)
#define EPD_CAP_EXT_CLOCK_TRIM (1U << 6)
#define EPD_CAP_EXT_CLOCK_PROBE (1U << 5)
#define EPD_CAP_EXT_PANEL_ON_DEMAND (1U << 4)
#define EPD_CAP_EXT_RGB_TIMER (1U << 2)
#if defined(EPD_PROFILE_SSD1619_420_BW)
#define EPD_FEATURE_MONO_PANEL 1
#else
#define EPD_FEATURE_MONO_PANEL 0
#endif

#define EPD_CAP_CALENDAR           (1U << 0)
#define EPD_CAP_IMAGE              (1U << 1)
#define EPD_CAP_CLOCK_MODES        (1U << 2)
#define EPD_CAP_TODO               (1U << 3)
#define EPD_CAP_ANNOTATIONS        (1U << 4)
#define EPD_CAP_EXTERNAL_RESOURCES (1U << 5)
#define EPD_CAP_PARTIAL_REFRESH    (1U << 6)
#define EPD_CAP_EXTERNAL_FLASH     (1U << 7)
#define EPD_CAP_INTERNAL_STORAGE   (1U << 8)
#define EPD_CAP_HOLIDAY_TABLE      (1U << 9)
#define EPD_CAP_BROADCAST_CONFIG   (1U << 10)
#define EPD_CAP_TIME_STATUS        (1U << 11)
#define EPD_CAP_DFU                (1U << 12)
#define EPD_CAP_IDLE_DISCONNECT    (1U << 13)

/* bit 14-15：产品类型，0=full，1=lite，2=保留，3=支持按需唤醒。 */
#define EPD_CAP_PRODUCT_SHIFT 14U
#define EPD_CAP_PRODUCT_MASK  (3U << EPD_CAP_PRODUCT_SHIFT)
#define EPD_CAP_PRODUCT_FULL  (0U << EPD_CAP_PRODUCT_SHIFT)
#define EPD_CAP_PRODUCT_LITE  (1U << EPD_CAP_PRODUCT_SHIFT)
#define EPD_CAP_PRODUCT_WAKEUP (3U << EPD_CAP_PRODUCT_SHIFT)

/* 产品目标，不等于当前实现；网页只能读取下面过滤后的能力位。 */
#define EPD_TARGET_CAPABILITY_BITS (                                        \
    (EPD_FEATURE_CALENDAR           * EPD_CAP_CALENDAR)          |          \
    (EPD_FEATURE_IMAGE              * EPD_CAP_IMAGE)             |          \
    (EPD_FEATURE_CLOCK_MODES        * EPD_CAP_CLOCK_MODES)       |          \
    ((EPD_FEATURE_TODO || EPD_FEATURE_LITE_PERSONAL) * EPD_CAP_TODO) |      \
    ((EPD_FEATURE_ANNOTATIONS || EPD_FEATURE_LITE_ANNOTATIONS) * EPD_CAP_ANNOTATIONS) | \
    (EPD_FEATURE_EXTERNAL_RESOURCES * EPD_CAP_EXTERNAL_RESOURCES)|          \
    (EPD_FEATURE_PARTIAL_REFRESH    * EPD_CAP_PARTIAL_REFRESH)   |          \
    (EPD_FEATURE_EXTERNAL_FLASH     * EPD_CAP_EXTERNAL_FLASH)    |          \
    (EPD_FEATURE_INTERNAL_STORAGE   * EPD_CAP_INTERNAL_STORAGE)  |          \
    (EPD_FEATURE_HOLIDAY_TABLE      * EPD_CAP_HOLIDAY_TABLE)     |          \
    (EPD_FEATURE_BROADCAST_CONFIG   * EPD_CAP_BROADCAST_CONFIG)  |          \
    (EPD_FEATURE_TIME_STATUS        * EPD_CAP_TIME_STATUS)       |          \
    (EPD_FEATURE_DFU                * EPD_CAP_DFU)               |          \
    (EPD_FEATURE_IDLE_DISCONNECT    * EPD_CAP_IDLE_DISCONNECT)   |          \
    (EPD_IS_LITE ? EPD_CAP_PRODUCT_LITE : EPD_CAP_PRODUCT_FULL))

/* lite 已接入配置 NVM、时间状态、广播和年度表。仅公布已验证的可用入口；
 * 新能力须在端到端实现并验证后加入此掩码，不能只新增协议常量就开放。
 * 完整存储诊断/维护接口尚未提供，不宣告 INTERNAL_STORAGE 能力位。 */
#if EPD_IS_LITE
#define EPD_IMPLEMENTED_CAPABILITY_MASK \
    (EPD_CAP_CALENDAR | EPD_CAP_IMAGE | EPD_CAP_DFU | EPD_CAP_TIME_STATUS | EPD_CAP_BROADCAST_CONFIG | EPD_CAP_HOLIDAY_TABLE | EPD_CAP_IDLE_DISCONNECT | EPD_CAP_ANNOTATIONS | EPD_CAP_PRODUCT_MASK | (EPD_FEATURE_LITE_PERSONAL * (EPD_CAP_INTERNAL_STORAGE | EPD_CAP_TODO)))
#else
#define EPD_IMPLEMENTED_CAPABILITY_MASK 0xFFFFU
#endif
#define EPD_CAPABILITY_BITS \
    (EPD_TARGET_CAPABILITY_BITS & EPD_IMPLEMENTED_CAPABILITY_MASK)

#define EPD_CAPABILITY_LO ((uint8_t)(EPD_CAPABILITY_BITS & 0xFFU))
#define EPD_CAPABILITY_HI ((uint8_t)((EPD_CAPABILITY_BITS >> 8) & 0xFFU))

/* Derive the hardware policy from the same identity exposed over BLE.
 * Full/Lite retain manual shutdown/critical-battery recovery, while only
 * product type 3 may stop advertising to wait for a GPIO wakeup. */
#define EPD_FEATURE_ON_DEMAND_WAKEUP \
    ((EPD_CAPABILITY_BITS & EPD_CAP_PRODUCT_MASK) == EPD_CAP_PRODUCT_WAKEUP)

/* 编译期校验：能力位必须落在 16 位内，且产品位与 profile 一致。 */
typedef char epd_capability_fits_u16[(EPD_CAPABILITY_BITS <= 0xFFFFU) ? 1 : -1];
typedef char epd_capability_product_matches_profile[
    (((EPD_CAPABILITY_BITS & EPD_CAP_PRODUCT_MASK) ==
      (EPD_IS_LITE ? EPD_CAP_PRODUCT_LITE : EPD_CAP_PRODUCT_FULL)) ? 1 : -1)];

/* 依赖校验：能力位不能比功能开关更“乐观”。 */
#if EPD_FEATURE_PARTIAL_REFRESH && !EPD_FEATURE_CALENDAR
#error "partial refresh currently only backs the calendar/clock renderer"
#endif

#endif /* EPD_FEATURES_H */
