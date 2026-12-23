#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "epd_protocol.h"
#include "resource_protocol.h"
#include "resource_transfer.h"
#include "sdk_errors.h"

static unsigned depth, sends;
static uint32_t result;
static uint8_t expected[4] = {EPD_RSP_RESOURCE, 0, 0, RS_INCOMPATIBLE};

void test_critical_enter(void) { ++depth; }
void test_critical_exit(void) { assert(depth); --depth; }

static uint32_t send_reply(void *context, uint32_t gen, uint8_t *data, uint16_t length)
{
    (void)context;
    assert(!depth && gen && resource_transfer_reply_pending());
    assert(length == sizeof(expected) && !memcmp(data, expected, length));
    ++sends;
    return result;
}

static void process(uint32_t gen, bool connected, bool idle)
{
    resource_transfer_process(NULL, gen, connected, idle, 0, resource_protocol_execute, send_reply);
}

int main(void)
{
    uint8_t q[RESOURCE_PACKET_MAX + 1] = {EPD_CMD_RESOURCE};
    resource_transfer_receive(q, 2, 1);
    resource_transfer_receive(q, sizeof(q), 1);
    assert(!resource_transfer_busy());
    for (unsigned n = 3; n <= RESOURCE_PACKET_MAX; ++n) {
        q[1] = expected[1] = n;
        q[2] = expected[2] = 255U - n;
        resource_transfer_receive(q, n, 1);
        q[2] ^= 1;
        process(1, true, false);
        assert(resource_transfer_busy() && !resource_transfer_reply_pending());
        result = NRF_ERROR_BUSY;
        process(1, true, true);
        resource_transfer_receive(q, n, 1);
        result = NRF_SUCCESS;
        process(1, true, true);
        assert(!resource_transfer_busy());
    }
    assert(sends == 2U * (RESOURCE_PACKET_MAX - 2U));
    unsigned before = sends;
    resource_transfer_receive(q, 3, 1);
    process(2, true, true);
    assert(sends == before && !resource_transfer_busy());
    expected[2] = q[2];
    resource_transfer_receive(q, 3, 3);
    result = NRF_ERROR_RESOURCES;
    process(3, true, true);
    assert(sends == before + 1 && resource_transfer_reply_pending());
    process(3, false, true);
    assert(!resource_transfer_busy() && sends == before + 1);
    /* A reconnect can precede the next main-loop turn. */
    result = NRF_SUCCESS;
    for (uint32_t gen = 4; gen < 2004; gen += 2) {
        resource_transfer_receive(q, 3, gen);
        if (gen & 2U) {
            result = NRF_ERROR_BUSY;
            process(gen, true, true);
            assert(resource_transfer_reply_pending());
        }
        q[2] = ++expected[2];
        resource_transfer_receive(q, 3, gen + 1U);
        before = sends;
        result = NRF_SUCCESS;
        process(gen + 1U, true, true);
        assert(sends == before + 1U && !resource_transfer_busy());
    }
    resource_transfer_receive(q, 3, UINT32_MAX);
    resource_transfer_disconnected();
    assert(!resource_transfer_busy());
    resource_transfer_receive(q, 3, 0);
    process(UINT32_MAX, true, true);
    assert(resource_transfer_busy());
    resource_transfer_disconnected();
    assert(!resource_transfer_busy());
    puts("PASS: Lite resource rejection lengths, busy retry and connection changes");
    return 0;
}
