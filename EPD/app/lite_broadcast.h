#ifndef LITE_BROADCAST_H
#define LITE_BROADCAST_H
#include <stdbool.h>
#include <stdint.h>
#include "EPD_config.h"
void lite_broadcast_init(void);
bool lite_broadcast_wakeup_valid(const epd_config_t *config);
/* Product type 3 only; existing Full/Lite always keep advertising available. */
uint32_t lite_broadcast_policy(void);
bool lite_broadcast_on_demand(void);
uint16_t lite_broadcast_interval(void);
/* Business-idle seconds. Zero leaves the connection open while idle. */
uint16_t lite_idle_timeout_seconds(void);
void lite_broadcast_applied(bool on_demand);
void lite_broadcast_request(const uint8_t *data, uint16_t length, uint32_t generation);
/* Disconnect/CCCD disable discards transport state; accepted NVM still drains. */
void lite_broadcast_disconnect(void);
/* Process writes from main; response remains owned until sent or disconnected. */
void lite_broadcast_process(const epd_config_t *config);
const uint8_t *lite_broadcast_response(uint16_t *length, uint32_t *generation);
void lite_broadcast_response_sent(void);
bool lite_broadcast_busy(void);
#endif
