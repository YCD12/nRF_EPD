/* Firmware review 2026-11-04: resource-reply delivery-failure recovery.
 *
 * Production code under test:
 *   EPD/service/resource_transfer.c  (resource_transfer_process, reply_pending branch)
 *   EPD/service/EPD_service.c:457-463 (display worker early-return while a resource
 *                              reply is pending)
 *
 * Original defect: every reply-send error was ignored. A connected peer whose
 * command-characteristic notifications are disabled makes HVX return
 * NRF_ERROR_INVALID_STATE forever; reply_pending then never cleared and
 * epd_gui_update() deferred display work indefinitely (the 60 s resource
 * session timeout only covers a resource_protocol_entered() maintenance
 * session, not a plain STATUS/READ/VERIFY request). A reconnect was the only
 * recovery.
 *
 * Delivery contract:
 *   NRF_SUCCESS                                  -> reply_pending = false
 *   NRF_ERROR_RESOURCES / NRF_ERROR_BUSY         -> retry on a later turn
 *   any other error (INVALID_STATE, INVALID_PARAM, ...) -> terminal, drop
 * A dropped reply lets the display worker run again; the peer's retried
 * request is re-executed/deduplicated and answered when it can receive.
 *
 * Run by tests/run_host_tests.sh with the production transfer and CRC code.
 */
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "epd_protocol.h"
#include "resource_protocol.h"
#include "resource_transfer.h"
#include "sdk_errors.h"

/* ---- protocol side stubs (no Flash / no store in this unit test) ---- */
static bool s_entered;
static unsigned s_execute_calls;

/* tests/font_transfer_stubs/app_util_platform.h maps the critical region to
 * these hooks; single-threaded host test, so they only count nesting. */
static int s_critical_depth;
void test_critical_enter(void) { s_critical_depth++; }
void test_critical_exit(void) { s_critical_depth--; }

static uint32_t inject_reset, inject_send, inject_execute;
static uint8_t last_token;

static void reconnect(uint32_t gen) {
    const uint8_t q[] = {EPD_CMD_RESOURCE, 0, 0x77};
    resource_transfer_disconnected();
    resource_transfer_receive(q, sizeof(q), gen);
}

void resource_protocol_reset(void) {
    assert(!s_critical_depth && resource_transfer_running());
    s_entered = false;
    if (inject_reset) {
        reconnect(inject_reset);
        inject_reset = 0;
    }
}
bool resource_protocol_entered(void) { return s_entered; }
uint8_t resource_protocol_execute(const uint8_t *q, uint8_t n, uint8_t *a) {
    (void)n;
    assert(!s_critical_depth && resource_transfer_running());
    last_token = q[2];
    if (inject_execute) {
        reconnect(inject_execute);
        inject_execute = 0;
        /* Execution owns the request until it returns, even after disconnect. */
        assert(resource_transfer_running() && q[2] == last_token);
    }
    s_execute_calls++;
    a[0] = EPD_RSP_RESOURCE;
    a[1] = q[1];
    a[2] = q[2];
    a[3] = RS_OK;
    return 4;
}

/* ---- mock notification transport ---- */
static uint32_t s_send_result;
static unsigned s_send_calls;

static uint32_t mock_send(void *context, uint32_t generation, uint8_t *data, uint16_t length) {
    (void)context;
    (void)generation;
    (void)data;
    (void)length;
    s_send_calls++;
    if (inject_send) {
        reconnect(inject_send);
        inject_send = 0;
    }
    return s_send_result;
}

static void pump(uint32_t now) {
    resource_transfer_process(NULL, 1U, true, true, now, resource_protocol_execute, mock_send);
}

static void request(uint8_t token) {
    const uint8_t status_request[] = {EPD_CMD_RESOURCE, 0x00, token};
    resource_transfer_receive(status_request, sizeof(status_request), 1U);
}

int main(void) {
    /* Baseline sanity: a successful reply send clears the pending slot. */
    s_send_result = NRF_SUCCESS;
    s_critical_depth = 0;
    pump(0U);
    assert(s_critical_depth == 0);

    /* 1) Terminal delivery failures are dropped after one turn, so
     *    resource_transfer_reply_pending() no longer blocks the display
     *    worker in EPD/service/EPD_service.c:457-463. */
    {
        const uint32_t terminal[] = {NRF_ERROR_INVALID_STATE, NRF_ERROR_INVALID_PARAM};
        for (unsigned i = 0; i < sizeof(terminal) / sizeof(terminal[0]); i++) {
            unsigned executes_before = s_execute_calls;
            s_send_result = terminal[i];
            request((uint8_t)(0x10U + i)); /* unique request: bypass dedup cache */
            pump(1U + i);
            assert(s_execute_calls == executes_before + 1U);
            assert(s_send_calls >= 1U);
            assert(!resource_transfer_reply_pending()); /* fixed contract */
            /* The display worker can run again; queue a later request and
             * verify the transport is still usable. */
            s_send_result = NRF_SUCCESS;
            request((uint8_t)(0x20U + i));
            pump(10U + i);
            assert(!resource_transfer_reply_pending());
        }
    }

    /* 2) Transient backpressure stays retryable: NRF_ERROR_RESOURCES and
     *    NRF_ERROR_BUSY must NOT drop the reply. */
    {
        const uint32_t transient[] = {NRF_ERROR_RESOURCES, NRF_ERROR_BUSY};
        for (unsigned i = 0; i < sizeof(transient) / sizeof(transient[0]); i++) {
            s_send_result = transient[i];
            request((uint8_t)(0x30U + i));
            pump(20U + i);
            assert(resource_transfer_reply_pending()); /* retry on later turn */
            s_send_result = NRF_SUCCESS;
            pump(21U + i);
            assert(!resource_transfer_reply_pending());
        }
    }

    /* 3) A disconnect/generation change still clears a pending reply. */
    {
        s_send_result = NRF_ERROR_RESOURCES;
        request(0x40);
        pump(30U);
        assert(resource_transfer_reply_pending());
        resource_transfer_process(NULL, 2U, false, true, 31U, resource_protocol_execute, mock_send);
        assert(!resource_transfer_reply_pending());
    }

    /* Timeout discards a queued operation, including across tick rollover. */
    {
        uint8_t packet[] = {EPD_CMD_RESOURCE, 0x00, 0x50};
        s_send_result = NRF_SUCCESS;
        resource_transfer_receive(packet, sizeof(packet), 3U);
        resource_transfer_process(NULL, 3U, true, true, UINT32_MAX - 29U,
                                  resource_protocol_execute, mock_send);
        unsigned before = s_execute_calls;
        s_entered = true;
        ++packet[2];
        resource_transfer_receive(packet, sizeof(packet), 3U);
        resource_transfer_process(NULL, 3U, true, false, 29U, resource_protocol_execute, mock_send);
        assert(resource_transfer_busy() && s_entered);
        resource_transfer_process(NULL, 3U, true, true, 30U, resource_protocol_execute, mock_send);
        assert(!resource_transfer_busy() && !s_entered && s_execute_calls == before);

        /* A first packet queued on the new link survives even if the old
         * session has expired. A pending packet from an older link must not. */
        s_entered = true;
        resource_transfer_receive(packet, sizeof(packet), 4U);
        resource_transfer_process(NULL, 4U, true, true, 31U, resource_protocol_execute, mock_send);
        assert(!s_entered && !resource_transfer_busy() && s_execute_calls == before + 1U);
        ++packet[2];
        resource_transfer_receive(packet, sizeof(packet), 4U);
        resource_transfer_process(NULL, 5U, true, true, 32U, resource_protocol_execute, mock_send);
        assert(!resource_transfer_busy() && s_execute_calls == before + 1U);
        assert(!s_critical_depth);
    }

    /* Alternate waiting requests and congested replies across fast reconnects. */
    for (uint32_t gen = 6; gen < 2006; gen += 2) {
        uint8_t q[] = {EPD_CMD_RESOURCE, 0, 1};
        resource_transfer_receive(q, sizeof(q), gen);
        if (gen & 2U) {
            s_send_result = NRF_ERROR_BUSY;
            resource_transfer_process(NULL, gen, true, true, gen, resource_protocol_execute, mock_send);
            assert(resource_transfer_reply_pending());
        }
        q[2] = 2;
        resource_transfer_receive(q, sizeof(q), gen + 1U);
        unsigned before = s_execute_calls;
        s_send_result = NRF_SUCCESS;
        resource_transfer_process(NULL, gen + 1U, true, true, gen, resource_protocol_execute, mock_send);
        assert(s_execute_calls == before + 1U && !resource_transfer_busy());
    }

    /* Inject reconnects inside slow activation and inside the send callback. */
    inject_reset = 3001;
    resource_transfer_process(NULL, 3000, false, true, 10, resource_protocol_execute, mock_send);
    assert(resource_transfer_busy());
    resource_transfer_process(NULL, 3001, false, true, 11, resource_protocol_execute, mock_send);
    assert(resource_transfer_busy());
    unsigned before = s_execute_calls;
    inject_send = 3002;
    resource_transfer_process(NULL, 3001, true, true, 12, resource_protocol_execute, mock_send);
    assert(s_execute_calls == before + 1 && last_token == 0x77 && resource_transfer_busy());
    resource_transfer_process(NULL, 3002, true, true, 13, resource_protocol_execute, mock_send);
    assert(s_execute_calls == before + 2 && !resource_transfer_busy());
    reconnect(3003);
    resource_transfer_disconnected();
    assert(!resource_transfer_busy());
    resource_transfer_process(NULL, 3003, true, true, 14, resource_protocol_execute, mock_send);
    assert(s_execute_calls == before + 2);

    /* An in-flight write cannot share its buffer. The peer retries on the
     * new connection after the old notification was rejected. */
    uint8_t write[] = {EPD_CMD_RESOURCE, 3, 0x55};
    resource_transfer_receive(write, sizeof(write), 3003);
    inject_execute = 3004;
    s_send_result = NRF_ERROR_INVALID_STATE;
    resource_transfer_process(NULL, 3003, true, true, 15, resource_protocol_execute, mock_send);
    assert(last_token == 0x55 && !resource_transfer_busy());
    s_send_result = NRF_SUCCESS;
    resource_transfer_receive(write, sizeof(write), 3004);
    resource_transfer_process(NULL, 3004, true, true, 16, resource_protocol_execute, mock_send);
    assert(s_execute_calls == before + 4 && !resource_transfer_busy());

    printf("PASS: resource reply delivery contract "
           "(terminal errors drop, RESOURCES/BUSY retry, disconnect clears)\n");
    return 0;
}
