#ifndef LITE_HOLIDAY_TRANSFER_H
#define LITE_HOLIDAY_TRANSFER_H
#include <stdbool.h>
#include <stdint.h>
void lite_holiday_receive(const uint8_t *data, uint16_t length, uint32_t generation);
/* Also used on CCCD disable; never abandons an accepted Flash operation. */
void lite_holiday_disconnected(void);
/* Main-only; committed record ID or zero, including commits completed offline. */
uint8_t lite_holiday_transfer_process(uint32_t now, uint16_t mtu_payload);
const uint8_t *lite_holiday_reply(uint16_t *length, uint32_t *generation);
void lite_holiday_reply_sent(void);
bool lite_holiday_transfer_busy(void);
#endif
