#ifndef RESOURCE_TRANSFER_H
#define RESOURCE_TRANSFER_H
#include <stdbool.h>
#include <stdint.h>

/* Call from the disconnect event before the next link can submit writes. */
void resource_transfer_disconnected(void);
bool resource_transfer_running(void);
bool resource_transfer_reply_pending(void);
bool resource_transfer_busy(void);
/* RX only copies bounded bytes; process performs SPI work and notifications. */
void resource_transfer_receive(const uint8_t *data, uint16_t length, uint32_t generation);
/* Lite passes only the three-byte header to its stateless protocol handler,
 * which returns a four-byte rejection. Full processes the complete packet. */
void resource_transfer_process(void *context, uint32_t generation, bool connected,
                               bool idle, uint32_t now,
                               uint8_t (*execute)(const uint8_t *, uint8_t, uint8_t *),
                               uint32_t (*send)(void *, uint32_t, uint8_t *, uint16_t));
#endif
