#include "lite_broadcast.h"
#include "clock_calibration.h"
#include "adv_schedule.h"
#include "lite_nvm.h"
#include "epd_features.h"
#include "epd_ext_protocol.h"
#include "resource_store.h"
#include "app_util_platform.h"
#include <string.h>

/* interval is in 0.625 ms units; schema/flags complete the five-byte record. */
static uint8_t saved[5], applied[5], candidate[6], request[10], reply[20];
static int16_t clock_ppm;
static uint16_t idle_timeout;
static volatile uint8_t request_length;
static uint8_t reply_length, operation, token, record, write_type;
static uint32_t request_generation, reply_generation, revision, crc;
static bool reply_allowed;

static bool valid(const uint8_t *data)
{
    uint16_t interval = (uint16_t)data[1] | ((uint16_t)data[2] << 8);
    return adv_policy_valid(adv_policy_decode(data)) && interval >= 32U && interval <= 16384U;
}

bool lite_broadcast_wakeup_valid(const epd_config_t *config)
{
    uint8_t pin = config->wakeup_pin;
    if (pin > 31U || (EPD_BOARD_RESERVED_PINS & (1UL << pin))) return false;
    const uint8_t *pins = (const uint8_t *)config;
    for (unsigned i = 0; i < 11U; ++i) {
        if (i != 7U && i != 8U && pins[i] == pin) return false;
    }
    return true;
}

void lite_broadcast_init(void)
{
    const uint8_t defaults[5] = {0, 0x40, 0x06, 1, 0}; /* 1 second */
    uint16_t length;
    if (!lite_store_read(2, saved, sizeof(saved), &length, &revision, &crc) ||
        length != sizeof(saved) || !valid(saved)) {
        memcpy(saved, defaults, sizeof(saved));
        revision = crc = 0U;
    }
    if (!EPD_FEATURE_ON_DEMAND_WAKEUP && saved[0] == 1U) {
        /* Retire a legacy demand-mode setting without erasing Flash at boot.
         * Keep its interval; the next explicit save must persist mode=0. */
        saved[0] = 0U;
        revision = crc = 0U;
    }
    memcpy(applied, saved, sizeof(saved));
    uint8_t idle[6];
    clock_ppm = APP_CLOCK_CALIBRATION_PPM;
    idle_timeout = EPD_IDLE_TIMEOUT_DEFAULT_S;
    if (lite_store_read(LITE_IDLE_CONFIG_TYPE, idle, sizeof(idle), &length, NULL, NULL) &&
        (length == 4U || length == 6U) && idle[0] == 'I' && idle[1] == 'D') {
        idle_timeout = resource_decode_u16(idle + 2);
        if (length == 6U && clock_ppm_valid((int16_t)resource_decode_u16(idle + 4)))
            clock_ppm = (int16_t)resource_decode_u16(idle + 4);
    }
    app_clock_apply_ppm(clock_ppm);
    request_length = reply_length = write_type = 0U;
    reply_allowed = false;
}

uint32_t lite_broadcast_policy(void) { return adv_policy_decode(saved); }
bool lite_broadcast_on_demand(void) { return EPD_FEATURE_ON_DEMAND_WAKEUP && saved[0] == 1U; }
uint16_t lite_broadcast_interval(void) { return (uint16_t)saved[1] | ((uint16_t)saved[2] << 8); }
uint16_t lite_idle_timeout_seconds(void) { return idle_timeout; }
void lite_broadcast_applied(bool on_demand)
{
    memcpy(applied, saved, sizeof(saved));
    if (saved[0] == 1U && !on_demand) applied[0] = 0U;
}

void lite_broadcast_request(const uint8_t *data, uint16_t length, uint32_t generation)
{
    /* The pending frame does not own candidate/NVM. A new connection may
     * queue one GET/SET while the previous connection's write drains. */
    if (length < 5U || length > sizeof(request) || request_length || reply_length) return;
    memcpy(request, data, length);
    request_generation = generation;
    request_length = (uint8_t)length;
}

void lite_broadcast_disconnect(void)
{
    request_length = reply_length = 0U;
    reply_allowed = false;
}

static void respond(uint8_t result)
{
    /* Disconnect runs in the BLE observer: publish atomically with its reset. */
    CRITICAL_REGION_ENTER();
    if (reply_allowed) {
        reply[0] = EPD_RSP_EXT;
        reply[1] = operation;
        reply[2] = record;
        reply[3] = token;
        reply[4] = result;
        reply_length = 5U;
        if (result == RS_OK && record == EPD_EXT_RECORD_CLOCK_TRIM) {
            reply_length = clock_trim_reply(reply, clock_ppm);
        } else if (result == RS_OK && record == EPD_EXT_RECORD_IDLE_TIMEOUT) {
            reply[5] = (uint8_t)idle_timeout;
            reply[6] = (uint8_t)(idle_timeout >> 8);
            reply_length = 7U;
        } else if (result == RS_OK && operation == EPD_EXT_OP_GET) {
            memcpy(reply + 5, saved, 5);
            memcpy(reply + 10, applied, 5);
            reply[15] = memcmp(saved, applied, 5) != 0;
            reply_length = 16U;
        } else if (result == RS_OK) {
            resource_put_u32(reply + 5, revision);
            resource_put_u32(reply + 9, crc);
            reply[13] = memcmp(saved, applied, 5) != 0;
            reply_length = 14U;
        }
    }
    CRITICAL_REGION_EXIT();
}

void lite_broadcast_process(const epd_config_t *config)
{
    if (write_type) {
        bool ok;
        uint32_t completed_revision, completed_crc;
        if (!lite_nvm_take(write_type, &ok, &completed_revision, &completed_crc)) return;
        if (ok) {
            if (write_type == LITE_IDLE_CONFIG_TYPE) {
                idle_timeout = resource_decode_u16(candidate + 2);
                clock_ppm = (int16_t)resource_decode_u16(candidate + 4);
                app_clock_apply_ppm(clock_ppm);
            } else {
                memcpy(saved, candidate, sizeof(saved));
                revision=completed_revision; crc=completed_crc;
            }
        }
        write_type = 0U;
        respond(ok ? RS_OK : RS_IO);
    }
    uint8_t data[10], length = 0U;
    CRITICAL_REGION_ENTER();
    if (request_length && !reply_length) {
        length = request_length;
        memcpy(data, request, length);
        reply_generation = request_generation;
        request_length = 0U;
        reply_allowed = true;
    }
    CRITICAL_REGION_EXIT();
    if (!length) return;
    operation = data[1];
    record = data[2];
    token = data[4];
    if (data[3] != 1U || token == 0U) { respond(RS_INVALID); return; }
    if (operation == EPD_EXT_OP_GET && length == 5U) { respond(RS_OK); return; }
    if (operation != EPD_EXT_OP_SET) { respond(RS_INVALID); return; }

    uint8_t type = 2U, size = sizeof(saved);
    if (record == EPD_EXT_RECORD_IDLE_TIMEOUT || record == EPD_EXT_RECORD_CLOCK_TRIM) {
        if (length != 7U) { respond(RS_INVALID); return; }
        uint16_t value = resource_decode_u16(data + 5);
        uint16_t idle = record == EPD_EXT_RECORD_IDLE_TIMEOUT ? value : idle_timeout;
        int16_t ppm = record == EPD_EXT_RECORD_CLOCK_TRIM ? (int16_t)value : clock_ppm;
        if (!clock_ppm_valid(ppm)) { respond(RS_INVALID); return; }
        if (idle == idle_timeout && ppm == clock_ppm) { respond(RS_OK); return; }
        candidate[0] = 'I'; candidate[1] = 'D';
        candidate[2] = (uint8_t)idle; candidate[3] = (uint8_t)(idle >> 8);
        candidate[4] = (uint8_t)ppm; candidate[5] = (uint8_t)((uint16_t)ppm >> 8);
        type = LITE_IDLE_CONFIG_TYPE;
        size = ppm == APP_CLOCK_CALIBRATION_PPM ? 4U : 6U;
    } else {
        if (length != 10U || !valid(data + 5)) { respond(RS_INVALID); return; }
        if (data[5] == 1U && !EPD_FEATURE_ON_DEMAND_WAKEUP) { respond(RS_INCOMPATIBLE); return; }
        if (data[5] == 1U && (!lite_broadcast_wakeup_valid(config) || !epd_config_is_saved(config))) {
            respond(RS_INVALID); return;
        }
        memcpy(candidate, data + 5, sizeof(saved));
        if (revision && memcmp(saved, candidate, sizeof(saved)) == 0) { respond(RS_OK); return; }
    }
    if (!lite_nvm_submit(type, candidate, size)) { respond(RS_BUSY); return; }
    write_type = type;
}

const uint8_t *lite_broadcast_response(uint16_t *length, uint32_t *generation)
{
    *length = reply_length;
    *generation = reply_generation;
    return reply;
}
void lite_broadcast_response_sent(void) { reply_length = 0U; }
bool lite_broadcast_busy(void) { return request_length || write_type || reply_length; }
