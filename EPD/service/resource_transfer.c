#include "resource_transfer.h"
#include "resource_protocol.h"
#include "resource_store.h"
#include "app_util_platform.h"
#include "sdk_errors.h"
#include <string.h>

#if defined(EPD_PROFILE_LITE)
/* Lite only echoes the operation and token with RS_INCOMPATIBLE. The BLE
 * ingress limit is still RESOURCE_PACKET_MAX, even for a long write. */
#define REQUEST_BYTES 3U
#define REPLY_BYTES   4U
#else
#define REQUEST_BYTES RESOURCE_PACKET_MAX
#define REPLY_BYTES   RESOURCE_PACKET_MAX
#endif

/* One request owns both buffers until its reply is delivered or dropped. */
enum { TRANSFER_IDLE, TRANSFER_PENDING, TRANSFER_RUNNING, TRANSFER_REPLY };
static struct {
    volatile uint32_t request_generation;
    volatile uint8_t phase;
    uint8_t length, reply_length;
#if !defined(EPD_PROFILE_LITE)
    volatile bool resetting;
    uint8_t previous_length;
    uint32_t previous_crc, generation, last_activity;
#endif
    uint8_t request[REQUEST_BYTES], reply[REPLY_BYTES];
} m;

bool resource_transfer_running(void)
{
#if !defined(EPD_PROFILE_LITE)
    if (m.resetting) return true;
#endif
    return m.phase == TRANSFER_RUNNING;
}

/* Called from the BLE disconnect event. A running operation still owns its
 * buffers. Only main may abort Flash updates and reload the resource table. */
void resource_transfer_disconnected(void)
{
    if (m.phase != TRANSFER_RUNNING) m.phase = TRANSFER_IDLE;
}
bool resource_transfer_reply_pending(void) { return m.phase == TRANSFER_REPLY; }
bool resource_transfer_busy(void) { return m.phase != TRANSFER_IDLE; }

void resource_transfer_receive(const uint8_t *data, uint16_t length, uint32_t generation)
{
    if (!data || length < 3 || length > RESOURCE_PACKET_MAX) return;
    CRITICAL_REGION_ENTER();
    if (m.phase == TRANSFER_IDLE ||
        (m.phase != TRANSFER_RUNNING && m.request_generation != generation)) {
        if (length > sizeof(m.request)) length = sizeof(m.request);
        memcpy(m.request, data, length);
        m.length = length;
        m.request_generation = generation;
        m.phase = TRANSFER_PENDING;
    }
    CRITICAL_REGION_EXIT();
}

void resource_transfer_process(void *context, uint32_t generation, bool connected,
                               bool idle, uint32_t now,
                               uint8_t (*execute)(const uint8_t *, uint8_t, uint8_t *),
                               uint32_t (*send)(void *, uint32_t, uint8_t *, uint16_t))
{
    /* Generation is supplied by the BLE service; an old reply is never sent
     * on a new connection. Mutations already executing may finish, but retry
     * after reconnect starts a fresh transaction and validates persisted data. */
#if defined(EPD_PROFILE_LITE)
    (void)now;
#else
    bool changed = m.generation != generation;
    bool expired = !changed && connected && resource_protocol_entered() &&
                   (uint32_t)(now - m.last_activity) >= 60U;
    if (changed || expired || (!connected &&
        (m.previous_length || resource_protocol_entered()))) {
        CRITICAL_REGION_ENTER();
        if (expired && m.request_generation == generation) m.phase = TRANSFER_IDLE;
        m.resetting = true;
        m.generation = generation;
        m.previous_length = 0;
        CRITICAL_REGION_EXIT();
        /* RX may queue the new link's first packet during this slow reload. */
        resource_protocol_reset();
        m.resetting = false;
    }
#endif
    if (!resource_transfer_busy()) return;
    /* Claim a packet atomically with respect to disconnect and RX. A later
     * generation can arrive after main sampled the connection. Leave it queued. */
    bool execute_now = false;
    CRITICAL_REGION_ENTER();
    int32_t age = (int32_t)(generation - m.request_generation);
    if (age != 0) {
        if (age > 0) m.phase = TRANSFER_IDLE;
    } else if (!connected) {
        /* Disconnect already cancelled old RX in the IRQ. A pending packet
         * may belong to a reconnect after main sampled the disconnected link. */
        if (m.phase == TRANSFER_REPLY) m.phase = TRANSFER_IDLE;
    } else if (m.phase == TRANSFER_PENDING && idle) {
        m.phase = TRANSFER_RUNNING;
        execute_now = true;
    }
    CRITICAL_REGION_EXIT();
    if (execute_now) {
#if defined(EPD_PROFILE_LITE)
        /* A stateless rejection has no write side effects to deduplicate. */
        m.reply_length = execute(m.request, m.length, m.reply);
#else
        /* Full caches the last reply so retransmissions do not repeat writes. */
        const uint32_t request_crc = resource_crc32(0U, m.request, m.length);
        if (m.previous_length != m.length || m.previous_crc != request_crc) {
            m.reply_length = execute(m.request, m.length, m.reply);
            m.previous_crc = request_crc;
            m.previous_length = m.length;
        }
        m.last_activity = now;
#endif
        m.phase = TRANSFER_REPLY;
    }
    if (m.phase == TRANSFER_REPLY && m.request_generation == generation) {
        /* Only transient congestion retains ownership for the next main turn. */
        uint32_t result = send(context, generation, m.reply, m.reply_length);
        if (result != NRF_ERROR_RESOURCES && result != NRF_ERROR_BUSY) {
            CRITICAL_REGION_ENTER();
            /* A reconnect during send may already have queued the next packet. */
            if (m.phase == TRANSFER_REPLY) m.phase = TRANSFER_IDLE;
            CRITICAL_REGION_EXIT();
        }
    }
}
