/* Host contract test for the lite time state machine and anchor throttling.
 * Stubs the internal NVM and resource helpers so no SoftDevice/flash is used. */
#include "lite_time.h"
#include "epd_ext_protocol.h"
#include "resource_store.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

static bool anchor_valid;
static uint32_t anchor_date;
static uint8_t nvm_type;
static uint8_t nvm_payload[32];
static uint16_t nvm_length;
static bool nvm_pending, nvm_done, nvm_ok;
static uint8_t nvm_submits;

bool lite_store_read(uint8_t type, void *data, uint16_t capacity,
                     uint16_t *length, uint32_t *revision, uint32_t *crc)
{
    (void)revision; (void)crc;
    if (type != 3 || !anchor_valid) return false;
    if (capacity < 9 || !data || !length) return false;
    uint8_t *p = (uint8_t *)data;
    resource_put_u32(p, anchor_date);
    p[4] = EPD_TIME_BASIS_DEVICE_LOCAL_EPOCH;
    p[5] = EPD_TIME_SOURCE_RESTORED_ANCHOR;
    p[6] = 1;
    p[7] = 1; p[8] = 0;
    *length = 9;
    return true;
}

bool lite_nvm_submit(uint8_t type, const void *data, uint16_t length)
{
    if (nvm_pending) return false;
    if (type != 3 || !data || length > sizeof(nvm_payload)) return false;
    nvm_type = type;
    memcpy(nvm_payload, data, length);
    nvm_length = length;
    nvm_pending = true;
    nvm_done = false;
    nvm_submits++;
    return true;
}

bool lite_nvm_take(uint8_t type, bool *ok, uint32_t *revision, uint32_t *crc)
{
    if (!nvm_done || type != nvm_type) return false;
    if (ok) *ok = nvm_ok;
    if (revision) *revision = 1;
    if (crc) *crc = 0;
    nvm_done = false;
    nvm_pending = false;
    return true;
}

uint32_t resource_get_u32(const uint8_t *p)
{
    return p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}
void resource_put_u32(uint8_t *p, uint32_t v)
{
    for (unsigned i = 0; i < 4; i++) p[i] = (uint8_t)(v >> (8 * i));
}

static void finish_write(bool ok)
{
    nvm_done = true;
    nvm_ok = ok;
}

int main(void)
{
    /* Power-on reset never restores an anchor, even if one exists. */
    anchor_valid = true;
    anchor_date = 1767225600U; /* 2026-01-01 local */
    assert(lite_time_boot(true) == 0U);
    assert(!lite_time_valid() && !lite_time_has_date());

    /* Non-power-on reset with a committed anchor enters LAST_KNOWN. */
    assert(lite_time_boot(false) == anchor_date);
    assert(!lite_time_valid() && lite_time_has_date());
    uint8_t status[EPD_TIME_STATUS_LEN];
    lite_time_status(status, 0U);
    assert(status[1] == EPD_TIME_STATE_LAST_KNOWN);
    assert(status[2] == 1U && status[3] == 1U);

    /* Successful sync -> VALID, then one throttled anchor submit. */
    lite_time_sync(anchor_date + 6U * 3600U, EPD_TIME_SOURCE_SET_TIME, 100U);
    assert(lite_time_valid());
    lite_time_process(anchor_date + 6U * 3600U, 104U); /* before due */
    assert(nvm_submits == 0U);
    lite_time_process(anchor_date + 6U * 3600U, 106U); /* due */
    assert(nvm_submits == 1U && nvm_pending);
    assert(nvm_length == 9U && nvm_type == 3U);
    finish_write(true);
    lite_time_process(anchor_date + 6U * 3600U, 107U);
    assert(!nvm_pending);

    /* Same day within an hour must not write again. */
    lite_time_sync(anchor_date + 6U * 3600U + 60U, EPD_TIME_SOURCE_SET_TIME, 200U);
    lite_time_process(anchor_date + 6U * 3600U + 60U, 206U);
    assert(nvm_submits == 1U);

    /* A refreshed new day bypasses the hourly limit and writes once. */
    lite_time_refreshed(anchor_date + 86400U);
    lite_time_process(anchor_date + 86400U, 4000U);
    assert(nvm_submits == 2U && nvm_pending);
    finish_write(true);
    lite_time_process(anchor_date + 86400U, 4001U);
    assert(!nvm_pending);

    /* A failed write must be retried after the backoff, never ACKed as saved. */
    lite_time_sync(anchor_date + 2U * 86400U, EPD_TIME_SOURCE_SET_TIME, 5000U);
    lite_time_process(anchor_date + 2U * 86400U, 5005U);
    assert(nvm_submits == 3U && nvm_pending);
    finish_write(false);
    lite_time_process(anchor_date + 2U * 86400U, 5006U);
    assert(!nvm_pending);
    lite_time_process(anchor_date + 2U * 86400U, 5010U);
    assert(nvm_submits == 3U); /* due = now+30, not yet */
    lite_time_process(anchor_date + 2U * 86400U, 5040U);
    assert(nvm_submits == 4U && nvm_pending);
    finish_write(true);

    /* Wire packet: 0xAC, state, needs_sync, has_date, date, basis, source,
     * generation, token, reserved. */
    uint8_t packet[EPD_TIME_STATUS_LEN];
    lite_time_status(packet, 0x5AU);
    assert(packet[0] == EPD_RSP_TIME_STATUS && packet[1] == EPD_TIME_STATE_VALID);
    assert(packet[2] == 0U && packet[3] == 1U);
    assert(resource_get_u32(packet + 4) == anchor_date + 2U * 86400U);
    assert(packet[8] == EPD_TIME_BASIS_DEVICE_LOCAL_EPOCH);
    assert(packet[12] == 0x5AU);

    lite_time_process(anchor_date + 2U * 86400U, 5041U); /* consume completion */
    assert(lite_time_shutdown_ready(anchor_date + 2U * 86400U, 5041U));
    /* Shutdown expedites a just-synced date, but never interrupts accepted I/O. */
    lite_time_sync(anchor_date + 3U * 86400U, EPD_TIME_SOURCE_SET_TIME, 6000U);
    lite_time_prepare_shutdown(anchor_date + 3U * 86400U, 6000U);
    assert(!lite_time_shutdown_ready(anchor_date + 3U * 86400U, 6000U));
    lite_time_process(anchor_date + 3U * 86400U, 6000U);
    assert(nvm_pending && !lite_time_shutdown_ready(anchor_date + 3U * 86400U, 6000U));
    finish_write(false);lite_time_process(anchor_date + 3U * 86400U, 6001U);
    assert(lite_time_shutdown_ready(anchor_date + 3U * 86400U, 6001U));
    unsigned before=nvm_submits;
    /* A failure must never hold shutdown or retry on subsequent day changes. */
    for(unsigned i=0;i<100;i++) {
        lite_time_process(anchor_date + (3U+i)*86400U, 6002U+i*31U);
        assert(lite_time_shutdown_ready(anchor_date + (3U+i)*86400U, 6002U+i*31U));
    }
    assert(nvm_submits==before);
    /* An accepted write may exceed the admission deadline; never synthesize
     * completion. Only its actual result makes the anchor shutdown-ready. */
    lite_time_boot(true);
    lite_time_sync(anchor_date, EPD_TIME_SOURCE_SET_TIME, 100U);
    lite_time_prepare_shutdown(anchor_date, 100U);
    lite_time_process(anchor_date, 100U);assert(nvm_pending);
    lite_time_process(anchor_date, 200U);
    assert(!lite_time_shutdown_ready(anchor_date, 200U) && nvm_pending);
    finish_write(true);lite_time_process(anchor_date, 201U);
    assert(lite_time_shutdown_ready(anchor_date, 201U));
    lite_time_sync(anchor_date+60, EPD_TIME_SOURCE_SET_TIME, 210U);
    lite_time_prepare_shutdown(anchor_date+60, 210U);
    assert(lite_time_shutdown_ready(anchor_date+60, 210U)); /* same-day limit */
    /* Busy before admission is bounded, including uptime rollover. */
    lite_time_boot(true);nvm_pending=true;
    lite_time_sync(anchor_date, EPD_TIME_SOURCE_SET_TIME, UINT32_MAX-5U);
    lite_time_prepare_shutdown(anchor_date, UINT32_MAX-5U);
    lite_time_process(anchor_date, 3U);
    assert(!lite_time_shutdown_ready(anchor_date, 3U));
    lite_time_process(anchor_date, 4U);
    assert(lite_time_shutdown_ready(anchor_date, 4U));
    before=nvm_submits;nvm_pending=false;
    lite_time_process(anchor_date+86400U, 20U);
    assert(nvm_submits==before);
    lite_time_boot(true);assert(lite_time_shutdown_ready(0,0)); /* invalid date never persisted */

    puts("PASS: lite time throttling/status; shutdown failure/admission bound; accepted I/O drains");
    return 0;
}
