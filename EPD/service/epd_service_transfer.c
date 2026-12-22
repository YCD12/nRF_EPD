/*!
 * @file epd_service_transfer.c
 * @brief EPD 服务的图片分块传输：CRC16、块 ACK/状态、WRITE_BLOCK(RLE)、查询/复位
 *
 * 由 EPD/service/EPD_service.c 按职责拆出；跨模块接口声明见
 * epd_service_internal.h。只搬代码，不改行为/协议/时序。
 */

#include "EPD_service.h"
#include "epd_service_internal.h"

#include <stdbool.h>
#include <stddef.h>
#include <string.h>
#include "main.h"
#include "nrf_log.h"
#include "epd_clock_refresh.h"
#include "epd_cmd_policy.h"
#include "epd_refresh_policy.h"
#include "epd_rle.h"
#include "resource_store.h"

/* RLE 块解压输出缓冲。cmd_write_block 运行在 SoftDevice 事件中断（ISR）里：
 * 236 B 放静态区而不是栈（中断栈余量小）；ISR 内写块单线程顺序执行、
 * 不会重入，主循环也不触碰该缓冲。 */
static uint8_t s_rle_out[EPD_RLE_MAX_BLOCK];

// ============================================================================
// CRC16计算和传输响应函数
// ============================================================================

/**@brief 计算CRC16-CCITT校验值
 *
 * @details 使用多项式0x8408 (反转的0x1021)
 * 用于验证BLE传输数据的完整性
 *
 * @param[in] data  数据指针
 * @param[in] len  数据长度
 *
 * @return CRC16校验值
 */
uint16_t crc16_compute(const uint8_t* data, uint16_t len) {
    uint16_t crc = 0xFFFF;
    for (uint16_t i = 0; i < len; i++) {
        crc ^= data[i];
        for (uint8_t j = 0; j < 8; j++) {
            crc = (crc & 1) ? (crc >> 1) ^ 0x8408 : crc >> 1;
        }
    }
    return crc;
}

/**@brief 发送 0xA0/0xA1 实时应答，HVX 满时留一份最新副本给主循环重发
 *
 * @details 块 ACK 与状态查询是请求-应答类通知：SoftDevice 的 HVX 队列满时
 * 返回 NRF_ERROR_RESOURCES/NRF_ERROR_BUSY，此时不能丢应答，只保留最新一条
 * （latest wins：重复的 ACK/状态可容忍）交给 epd_control_notifications_process
 * 在主循环（含 HVN_TX_COMPLETE 唤醒后的下一轮）补发。其它错误直接丢弃：
 * 断连/参数错误重发也不会成功，而 on_disconnect/CCCD 关闭会清 pending。
 *
 * @param[in] p_epd  EPD服务结构指针
 * @param[in] data   应答数据（含命令字节，最大 7B）
 * @param[in] length 应答长度
 */
static void epd_bulk_reply_send(ble_epd_t* p_epd, uint8_t* data, uint16_t length) {
    if (length > sizeof(p_epd->bulk_reply)) return;
    uint32_t err = ble_epd_notification_try_send(p_epd, data, length);
    if (err == NRF_ERROR_RESOURCES || err == NRF_ERROR_BUSY) {
        CRITICAL_REGION_ENTER();
        memcpy(p_epd->bulk_reply, data, length);
        p_epd->bulk_reply_len = (uint8_t)length;
        p_epd->bulk_reply_pending = true;
        CRITICAL_REGION_EXIT();
    } else if (err == NRF_SUCCESS && p_epd->bulk_reply_pending) {
        /* 本次已入 HVX 队列，旧的待发副本已被更新，作废。 */
        CRITICAL_REGION_ENTER();
        p_epd->bulk_reply_pending = false;
        CRITICAL_REGION_EXIT();
    }
}

/**@brief 发送块响应(ACK/NACK)到APP
 *
 * @details 响应格式: [0xA0, block_id_L, block_id_H, status]
 * status: 0x00 = 成功(ACK), 0x01 = 失败(NACK,需重传)
 *
 * @param[in] p_epd  EPD服务结构指针
 * @param[in] block_id  块ID
 * @param[in] status  状态码(0x00=成功, 0x01=CRC错误)
 */
static void send_block_response(ble_epd_t* p_epd, uint16_t block_id, uint8_t status) {
    uint8_t rsp[] = {EPD_RSP_BLOCK_ACK, block_id & 0xFF, block_id >> 8, status};
    epd_bulk_reply_send(p_epd, rsp, sizeof(rsp));
}

/**@brief 发送传输状态响应到APP
 *
 * @details 响应格式: [0xA1, total_L, total_H, received_L, received_H, session_id, active]
 *
 * @param[in] p_epd  EPD服务结构指针
 */
static void send_transfer_status(ble_epd_t* p_epd) {
    /* [0xA1, total_L, total_H, received_L, received_H, session_id, active] */
    uint8_t rsp[7];
    rsp[0] = EPD_RSP_STATUS;
    rsp[1] = p_epd->transfer_ctx.total_blocks & 0xFF;
    rsp[2] = p_epd->transfer_ctx.total_blocks >> 8;
    rsp[3] = p_epd->transfer_ctx.received_blocks & 0xFF;
    rsp[4] = p_epd->transfer_ctx.received_blocks >> 8;
    rsp[5] = p_epd->transfer_ctx.session_id;
    rsp[6] = p_epd->transfer_ctx.transfer_active ? 1 : 0;

    epd_bulk_reply_send(p_epd, rsp, sizeof(rsp));
    NRF_LOG_INFO("[EPD]: Transfer status sent: total=%d, received=%d, session=%d, active=%d\n",
                 p_epd->transfer_ctx.total_blocks, p_epd->transfer_ctx.received_blocks,
                 p_epd->transfer_ctx.session_id, p_epd->transfer_ctx.transfer_active);
}

void cmd_write_block(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* CRC 分块顺序写入 */
{
    if (length < 8U) return;
    uint16_t id = resource_decode_u16(p_data + 1);
    uint16_t field = resource_decode_u16(p_data + 3);
    uint16_t total = field & 0x7FFFU;
    uint8_t cfg = p_data[5];
    uint16_t bytes = length - 8U;
    uint8_t *pixels = p_data + 6;
    image_transfer_ctx_t *rx = &p_epd->transfer_ctx;
    uint8_t status = EPD_BLOCK_STATUS_RESTART;

    /* The BLE callback only validates and streams. Main owns all resets,
     * BUSY waits, configuration writes and the visible mode transition. */
    if (epd_picture_write_blocked(p_epd->is_refreshing) || p_epd->disconnect_pending ||
        (!EPD_IS_LITE && !p_epd->gpio_connection_ref) || p_epd->cmd_queue.is_processing ||
        p_epd->init_pending || p_epd->init_running || p_epd->init_ack_pending ||
        p_epd->picture_entry_pending) goto reply;

    bool cold = !p_epd->epd || (EPD_IS_LITE && !p_epd->gpio_connection_ref) ||
                (epd_is_clock_mode((display_mode_t)p_epd->config.display_mode) && !rx->prepared);
    if (cold && id) goto reply;
    status = EPD_BLOCK_STATUS_INVALID;
    if (!bytes || bytes > sizeof(s_rle_out) || !epd_block_total_valid(total) || id >= total)
        goto reply;
    status = EPD_BLOCK_STATUS_CRC;
    if (crc16_compute(pixels, bytes) != resource_decode_u16(p_data + length - 2))
        goto reply;
    if (field & 0x8000U) {
        if (!epd_rle_decompress(pixels, bytes, s_rle_out, sizeof(s_rle_out), &bytes))
            goto reply;
        pixels = s_rle_out;
    }

    status = EPD_BLOCK_STATUS_INVALID;
    if (id == 0U) {
        if (rx->expired && cfg != 0x0FU) goto reply;
        if (cfg != 0x0FU && (cfg != 0U || EPD_FEATURE_MONO_PANEL)) goto reply;
        rx->transfer_active = true;
        rx->received_blocks = 0;
        rx->total_blocks = total;
        p_epd->image_last_activity = app_uptime_seconds();
        if (cold) {
            p_epd->picture_entry_pending = true;
            status = EPD_BLOCK_STATUS_RESTART;
            goto reply;
        }
        rx->continuation = cfg | 0xF0U;
        rx->remaining = (p_epd->epd->width / 8U) * p_epd->epd->height;
        EPD_ClearBusyAbort();
    } else {
        epd_block_accept_t accept = epd_block_accept(id, rx->received_blocks, rx->transfer_active);
        if (accept == EPD_BLOCK_REJECT || total != rx->total_blocks || cfg != rx->continuation) {
            rx->received_blocks = 0;
            status = EPD_BLOCK_STATUS_RESTART;
            goto reply;
        }
        if (accept == EPD_BLOCK_DUP) {
            status = EPD_BLOCK_STATUS_OK;
            goto reply;
        }
    }
    /* Never acknowledge a short last block as a complete plane. */
    if (bytes > rx->remaining || (id + 1U == total && bytes != rx->remaining)) goto reply;
    p_epd->epd->drv->write_ram(p_epd->epd, cfg, pixels, (uint8_t)bytes);
    if (epd_service_busy_error(p_epd)) {
        /* Never ACK or continue a plane after a failed DMA transfer. */
        rx->expired = true;
        p_epd->epd = NULL;
        status = EPD_BLOCK_STATUS_RESTART;
        goto reply;
    }
    rx->expired = false;
    rx->remaining -= bytes;
    rx->received_blocks++;
    /* Bit 0 tracks red and bit 1 tracks black, regardless of the current session. */
    uint8_t plane = (cfg & 1U) + 1U;
    if (rx->received_blocks == total) rx->incomplete_planes &= (uint8_t)~plane;
    else rx->incomplete_planes |= plane;
    p_epd->image_last_activity = app_uptime_seconds();
    status = EPD_BLOCK_STATUS_OK;
reply:
    send_block_response(p_epd, id, status);
}

void cmd_query_status(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 回传传输进度 */
{
    (void)p_data; (void)length;
    send_transfer_status(p_epd);
}

void cmd_reset_transfer(ble_epd_t *p_epd, uint8_t *p_data, uint16_t length) /* 清传输状态并打断时钟忙等 */
{
    if (p_epd->disconnect_pending || p_epd->cmd_queue.is_processing) return;
    image_transfer_ctx_t *rx = &p_epd->transfer_ctx;
    /* RESET changes the stream cursor. Previously written panel RAM stays put. */
    rx->total_blocks = rx->received_blocks = 0U;
    rx->session_id = length > 1U ? p_data[1] : 0U;
    p_epd->image_last_activity = app_uptime_seconds();
    /* 卡住时钟节拍但不改 display_mode。首块 WRITE_BLOCK 仍视为时钟模式，
     * 走全刷 Init，从而退出局刷窗口。 */
    p_epd->transfer_ctx.transfer_active = true;
    if (!p_epd->picture_entry_pending) EPD_RequestBusyAbort();
    epd_clock_refresh_invalidate();
    NRF_LOG_INFO("[EPD]: Transfer state reset, session_id=%d\n", p_epd->transfer_ctx.session_id);
}

/* The ISR replaces this slot with the most recent block/status reply.
 * Hold it stable for the single nonblocking HVX attempt and retirement. */
void epd_bulk_reply_process(ble_epd_t *p_epd)
{
    if (!p_epd->bulk_reply_pending) return;
    CRITICAL_REGION_ENTER();
    if (!p_epd->is_notification_enabled || p_epd->disconnect_pending ||
        p_epd->conn_handle == BLE_CONN_HANDLE_INVALID ||
        (p_epd->bulk_reply_pending &&
         ble_epd_notification_try_send(p_epd, p_epd->bulk_reply, p_epd->bulk_reply_len) == NRF_SUCCESS))
        p_epd->bulk_reply_pending = false;
    CRITICAL_REGION_EXIT();
}
