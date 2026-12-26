/**
 * @file epd_ext_protocol.h
 * @brief lite/full 共用的轻量扩展协议常量（P0 冻结，P1 实现）。
 *
 * 详见 docs/lite-p0-baseline-20261111.md §2.3-§2.6。
 * 数值一旦发布不得复用；新增字段只能通过 schema 版本演进。
 */
#ifndef EPD_EXT_PROTOCOL_H
#define EPD_EXT_PROTOCOL_H

#include <stdint.h>

/* 写入共享命令特征（0x0002）的扩展会话入口；对端未协商前不会主动发送。 */
#define EPD_CMD_EXT 0x27U

/* 通知特征（0x0002）上的扩展响应/ACK。 */
#define EPD_RSP_EXT 0xADU

/* 通知特征上的 TIME_STATUS 20 B 响应/通知。 */
#define EPD_RSP_TIME_STATUS 0xACU

/* 旧设计草案编号，保留不复用。 */
#define EPD_CMD_LITE_DATA 0x25U

/* 扩展请求 5 B 通用头。 */
#define EPD_EXT_HEADER_LEN 5U
#define EPD_EXT_OFF_CMD    0U
#define EPD_EXT_OFF_OP     1U
#define EPD_EXT_OFF_RECORD 2U
#define EPD_EXT_OFF_SCHEMA 3U
#define EPD_EXT_OFF_TOKEN  4U

/* 扩展响应 5 B 通用头。 */
#define EPD_EXT_RESP_HEADER_LEN 5U
#define EPD_EXT_RESP_OFF_RESULT 4U

/* 操作码。 */
#define EPD_EXT_OP_GET    0U
#define EPD_EXT_OP_SET    1U
#define EPD_EXT_OP_BEGIN  2U
#define EPD_EXT_OP_DATA   3U
#define EPD_EXT_OP_COMMIT 4U
#define EPD_EXT_OP_ABORT  5U

/* 记录 id。 */
#define EPD_EXT_RECORD_TIME_STATUS 1U
#define EPD_EXT_RECORD_BROADCAST   2U
#define EPD_EXT_RECORD_HOLIDAY     3U
#define EPD_EXT_RECORD_ANNOTATIONS 4U
#define EPD_EXT_RECORD_TODO        5U
#define EPD_EXT_RECORD_CALENDAR    6U
#define EPD_EXT_RECORD_CLOCK_TRIM 8U
#define EPD_EXT_RECORD_IDLE_TIMEOUT 7U
#define EPD_HOLIDAY_STATUS_CALENDAR_SYNC 2U
#define EPD_HOLIDAY_STATUS_TIMED_TODO 4U
#define EPD_HOLIDAY_STATUS_IDLE_TIMEOUT 8U
#define EPD_HOLIDAY_STATUS_TODO_16PX 16U
#define EPD_HOLIDAY_STATUS_TODO_CALENDAR_FONT 32U
#define EPD_HOLIDAY_STATUS_TODO_FONT_UPLOAD 64U
#define EPD_HOLIDAY_STATUS_TODO_COUNTS 128U
#define EPD_ANNOTATION_STATUS_NATIVE_BITMAPS 1U
#define EPD_IDLE_TIMEOUT_DEFAULT_S 120U
#define EPD_FULL_ADV_INTERVAL      400U /* 250 ms in 0.625 ms units */
#define EPD_ADV_INTERVAL_MIN       32U
#define EPD_ADV_INTERVAL_MAX       16384U

/* schema 版本。 */
#define EPD_EXT_SCHEMA_V1 1U
#define EPD_EXT_PERSONAL_READ_SCHEMA 2U /* Offset GET with notification-sized chunks. */

/* token：请求 1..255，0 保留给设备主动通知。 */
#define EPD_EXT_TOKEN_PUSH 0U
#define EPD_EXT_TOKEN_MIN  1U
#define EPD_EXT_TOKEN_MAX  255U

/* ------------------------------------------------------------------------- */
/* TIME_STATUS：固定 20 B，GET 请求为 [0x27,GET,record=1,schema, token]。     */
/* ------------------------------------------------------------------------- */
#define EPD_TIME_STATUS_LEN 20U

#define EPD_TIME_STATUS_OFF_OPCODE      0U
#define EPD_TIME_STATUS_OFF_STATE       1U
#define EPD_TIME_STATUS_OFF_NEEDS_SYNC  2U
#define EPD_TIME_STATUS_OFF_HAS_DATE    3U
#define EPD_TIME_STATUS_OFF_LAST_DATE   4U  /* u32 LE，本地 epoch 当日 00:00:00 */
#define EPD_TIME_STATUS_OFF_TIME_BASIS  8U
#define EPD_TIME_STATUS_OFF_SOURCE      9U
#define EPD_TIME_STATUS_OFF_GENERATION  10U /* u16 LE */
#define EPD_TIME_STATUS_OFF_TOKEN       12U
#define EPD_TIME_STATUS_OFF_FLAGS       13U
#define EPD_TIME_STATUS_RESERVED_OFF    14U

/* state。 */
#define EPD_TIME_STATE_INVALID    0U
#define EPD_TIME_STATE_LAST_KNOWN 1U
#define EPD_TIME_STATE_VALID      2U

/* time_basis。 */
#define EPD_TIME_BASIS_DEVICE_LOCAL_EPOCH 1U

/* source。 */
#define EPD_TIME_SOURCE_UNKNOWN            0U
#define EPD_TIME_SOURCE_SET_TIME           1U
#define EPD_TIME_SOURCE_SYNC_TIME_SILENT   2U
#define EPD_TIME_SOURCE_RESTORED_ANCHOR    3U
#define EPD_TIME_SOURCE_RTC_CONTINUOUS     4U

/* ------------------------------------------------------------------------- */
/* BROADCAST 记录：payload 5 B。                                              */
/* ------------------------------------------------------------------------- */
#define EPD_BROADCAST_PAYLOAD_LEN 5U
#define EPD_BROADCAST_MODE_PERSISTENT 0U
#define EPD_BROADCAST_MODE_ON_DEMAND  1U

/* ------------------------------------------------------------------------- */
/* HOLIDAY 记录：16 B 包头 + count*2 B，首版 count<=366，总长<=748 B。         */
/* ------------------------------------------------------------------------- */
#define EPD_HOLIDAY_HEADER_LEN 16U
#define EPD_HOLIDAY_MAX_COUNT  366U
#define EPD_HOLIDAY_MAX_BYTES  748U

/* BEGIN 附加字段（紧跟 5 B 通用头之后）。 */
#define EPD_HOLIDAY_BEGIN_OFF_YEAR       0U  /* u16 LE */
#define EPD_HOLIDAY_BEGIN_OFF_COUNT      2U  /* u16 LE */
#define EPD_HOLIDAY_BEGIN_OFF_TOTAL_LEN  4U  /* u16 LE：16 + 2*count */
#define EPD_HOLIDAY_BEGIN_OFF_CRC32      6U  /* u32 LE：整包 CRC32 */
#define EPD_HOLIDAY_BEGIN_FIELDS_LEN     10U

/* DATA 附加字段（紧跟 5 B 通用头之后）。 */
#define EPD_HOLIDAY_DATA_OFF_OFFSET    0U  /* u16 LE */
#define EPD_HOLIDAY_DATA_OFF_LENGTH    2U  /* u8：正文长度 */
#define EPD_HOLIDAY_DATA_OFF_CRC16     3U  /* u16 LE：正文 CRC16 */
#define EPD_HOLIDAY_DATA_FIELDS_LEN    5U

/* 编译期尺寸/预算校验。 */
typedef char epd_time_status_len_check[(EPD_TIME_STATUS_LEN == 20U) ? 1 : -1];
typedef char epd_ext_header_len_check[(EPD_EXT_HEADER_LEN == 5U) ? 1 : -1];
typedef char epd_holiday_header_len_check[(EPD_HOLIDAY_HEADER_LEN == 16U) ? 1 : -1];
typedef char epd_holiday_max_len_check[
    (EPD_HOLIDAY_HEADER_LEN + EPD_HOLIDAY_MAX_COUNT * 2U <= EPD_HOLIDAY_MAX_BYTES) ? 1 : -1];

#endif /* EPD_EXT_PROTOCOL_H */
