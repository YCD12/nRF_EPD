/* Compare against the actual SDK encoder and advertising state machine.
 * Only the SoftDevice calls and hardware utility headers are host shims. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "epd_advertising.h"
#include "epd_features.h"

static uint8_t device_name[248];
static uint16_t device_name_length;
static uint32_t name_error, uuid_error, configure_error, start_error;
static unsigned uuid_calls, uuid_fail_call, configure_calls, start_calls, stop_calls;
static bool bad_uuid_length;
static ble_gap_adv_params_t configured_params;
static const ble_gap_adv_data_t *configured_data;
static ble_adv_evt_t events[32];
static unsigned event_count;
_Static_assert(sizeof(epd_advertising_t) < sizeof(ble_advertising_t), "advertising RAM regression");
static const ble_uuid_t vendor_uuid = {1, BLE_UUID_TYPE_VENDOR_BEGIN};

enum observation_type { CONFIGURE, START, ADV_EVENT };
typedef struct {
    enum observation_type type;
    uint32_t result;
    ble_gap_adv_params_t params;
    uint8_t handle, tag;
    uint16_t adv_length, scan_length;
    uint8_t adv[31], scan[31];
    ble_adv_evt_t event;
} observation_t;
static observation_t observations[64];
static unsigned observation_count;

static observation_t *observe(enum observation_type type)
{
    assert(observation_count < sizeof(observations) / sizeof(observations[0]));
    observation_t *entry = &observations[observation_count++];
    memset(entry, 0, sizeof(*entry));
    entry->type = type;
    return entry;
}

uint32_t sd_ble_gap_device_name_get(uint8_t *out, uint16_t *length)
{
    if (name_error) return name_error;
    uint16_t copied = *length < device_name_length ? *length : device_name_length;
    memcpy(out, device_name, copied);
    *length = device_name_length;
    return NRF_SUCCESS;
}

uint32_t sd_ble_uuid_encode(const ble_uuid_t *uuid, uint8_t *length, uint8_t *out)
{
    ++uuid_calls;
    if (uuid_error && uuid_calls == uuid_fail_call) return uuid_error;
    if (uuid->type != BLE_UUID_TYPE_BLE && uuid->type != BLE_UUID_TYPE_VENDOR_BEGIN)
        return NRF_ERROR_INVALID_PARAM;
    *length = bad_uuid_length ? 4 : uuid->type == BLE_UUID_TYPE_BLE ? 2 : 16;
    if (out != NULL) {
        if (*length == 16) {
            const uint8_t base[16] = {0xec, 0x5a, 0x67, 0x1c, 0xc1, 0xb6, 0x46, 0xfb,
                                      0x8d, 0x91, 0x28, 0xd8, 0x22, 0x36, 0x75, 0x62};
            memcpy(out, base, 16);
        }
        unsigned offset = *length == 16 ? 12 : 0;
        out[offset] = (uint8_t)uuid->uuid;
        out[offset + 1] = (uint8_t)(uuid->uuid >> 8);
    }
    return NRF_SUCCESS;
}

uint32_t sd_ble_gap_addr_get(ble_gap_addr_t *addr)
{
    (void)addr;
    assert(!"unexpected address encoding");
    return NRF_ERROR_NOT_SUPPORTED;
}

uint32_t sd_ble_gap_appearance_get(uint16_t *appearance)
{
    (void)appearance;
    assert(!"unexpected appearance encoding");
    return NRF_ERROR_NOT_SUPPORTED;
}

uint32_t sd_ble_gap_adv_set_configure(uint8_t *handle, const ble_gap_adv_data_t *data,
                                    const ble_gap_adv_params_t *params)
{
    ++configure_calls;
    observation_t *entry = observe(CONFIGURE);
    entry->handle = *handle;
    entry->result = configure_error;
    entry->params = *params;
    if (data) {
        entry->adv_length = data->adv_data.len;
        entry->scan_length = data->scan_rsp_data.len;
        assert(entry->adv_length <= sizeof(entry->adv) && entry->scan_length <= sizeof(entry->scan));
        memcpy(entry->adv, data->adv_data.p_data, entry->adv_length);
        memcpy(entry->scan, data->scan_rsp_data.p_data, entry->scan_length);
    }
    if (configure_error) return configure_error;
    assert(params != NULL);
    configured_params = *params;
    configured_data = data;
    *handle = 0;
    return NRF_SUCCESS;
}

uint32_t sd_ble_gap_adv_start(uint8_t handle, uint8_t tag)
{
    assert(handle == 0 && tag == 1);
    ++start_calls;
    observation_t *entry = observe(START);
    entry->handle = handle;
    entry->tag = tag;
    entry->result = start_error;
    return start_error;
}

uint32_t sd_ble_gap_adv_stop(uint8_t handle)
{
    assert(handle == 0);
    ++stop_calls;
    return NRF_SUCCESS;
}

static void on_adv(ble_adv_evt_t event)
{
    assert(event_count < sizeof(events) / sizeof(events[0]));
    events[event_count++] = event;
    observe(ADV_EVENT)->event = event;
}

static void reset_stubs(void)
{
    name_error = uuid_error = configure_error = start_error = 0;
    uuid_calls = uuid_fail_call = configure_calls = start_calls = stop_calls = 0;
    bad_uuid_length = false;
    configured_data = NULL;
    event_count = observation_count = 0;
}

static uint32_t compact_init(epd_advertising_t *adv, const ble_uuid_t *uuid)
{
    return epd_advertising_init(adv, uuid, 400, 0, 1, on_adv);
}

static void sdk_init(ble_advertising_t *reference, const ble_uuid_t *uuid)
{
    ble_advertising_init_t init = {0};
    init.advdata.name_type = BLE_ADVDATA_FULL_NAME;
    init.advdata.flags = BLE_GAP_ADV_FLAGS_LE_ONLY_GENERAL_DISC_MODE;
    init.srdata.uuids_complete.uuid_cnt = 1;
    init.srdata.uuids_complete.p_uuids = (ble_uuid_t *)uuid;
    init.config.ble_adv_fast_enabled = true;
    init.config.ble_adv_fast_interval = 400;
    init.config.ble_adv_fast_timeout = 0;
    init.config.ble_adv_on_disconnect_disabled = true;
    init.evt_handler = on_adv;
    assert(ble_advertising_init(reference, &init) == NRF_SUCCESS);
    ble_advertising_conn_cfg_tag_set(reference, 1);
}

static void compare_sdk(uint16_t name_length, const ble_uuid_t *uuid)
{
    ble_advertising_t reference = {0};
    epd_advertising_t compact = {0};
    reset_stubs();
    device_name_length = name_length;
    for (unsigned i = 0; i < sizeof(device_name); ++i) device_name[i] = (uint8_t)('A' + i % 26);
    sdk_init(&reference, uuid);
    assert(compact_init(&compact, uuid) == NRF_SUCCESS);
    assert(configure_calls == 2 && configured_data == NULL);
    assert(compact.adv_data.adv_data.len == reference.adv_data.adv_data.len);
    assert(compact.adv_data.scan_rsp_data.len == reference.adv_data.scan_rsp_data.len);
    assert(memcmp(compact.name_data, reference.enc_advdata[0], reference.adv_data.adv_data.len) == 0);
    assert(memcmp(compact.service_data, reference.enc_scan_rsp_data[0], reference.adv_data.scan_rsp_data.len) == 0);
    assert(compact.adv_data.adv_data.len <= 31);
    assert(compact.name_data[4] == (name_length > 26 ? BLE_GAP_AD_TYPE_SHORT_LOCAL_NAME
                                                       : BLE_GAP_AD_TYPE_COMPLETE_LOCAL_NAME));
    assert(compact.service_data[1] == (uuid->type == BLE_UUID_TYPE_BLE
           ? BLE_GAP_AD_TYPE_16BIT_SERVICE_UUID_COMPLETE : BLE_GAP_AD_TYPE_128BIT_SERVICE_UUID_COMPLETE));
    assert(compact.adv_data.adv_data.p_data == compact.name_data);
    assert(compact.adv_data.scan_rsp_data.p_data == compact.service_data);
    assert(memcmp(&compact.adv_params, &reference.adv_params, sizeof(compact.adv_params)) == 0);
    assert(compact.adv_handle == reference.adv_handle && compact.conn_cfg_tag == reference.conn_cfg_tag);
    assert(compact.interval == reference.adv_modes_config.ble_adv_fast_interval);
    assert(compact.timeout == reference.adv_modes_config.ble_adv_fast_timeout);
    epd_advertising_t before = compact;
    assert(compact_init(&compact, uuid) == NRF_ERROR_INVALID_STATE);
    assert(memcmp(&before, &compact, sizeof(compact)) == 0);
}

static void failures(void)
{
    assert(compact_init(NULL, &vendor_uuid) == NRF_ERROR_NULL);
    epd_advertising_t null_uuid = {0};
    assert(compact_init(&null_uuid, NULL) == NRF_ERROR_NULL);
    for (unsigned failure = 0; failure < 5; ++failure) {
        epd_advertising_t adv = {0};
        reset_stubs();
        uint32_t expected = NRF_ERROR_BUSY;
        if (failure == 0) name_error = expected;
        if (failure == 1 || failure == 2) { uuid_error = expected; uuid_fail_call = failure; }
        if (failure == 3) configure_error = expected;
        if (failure == 4) { bad_uuid_length = true; expected = NRF_ERROR_INVALID_PARAM; }
        assert(compact_init(&adv, &vendor_uuid) == expected);
        assert(!adv.initialized && !start_calls);
        assert(configure_calls == (failure == 3 ? 1U : 0U));
        reset_stubs();
        assert(compact_init(&adv, &vendor_uuid) == NRF_SUCCESS);
    }
    epd_advertising_t adv = {0};
    const ble_uuid_t invalid = {1, BLE_UUID_TYPE_UNKNOWN};
    reset_stubs();
    assert(compact_init(&adv, &invalid) == NRF_ERROR_INVALID_PARAM);
    assert(!adv.initialized && configure_calls == 0);
}

static uint32_t sdk_start(void *adv)
{
    return ble_advertising_start(adv, BLE_ADV_MODE_FAST);
}

static uint32_t compact_start(void *adv)
{
    return epd_advertising_start(adv);
}

static void lifecycle(bool reference)
{
    ble_advertising_t sdk = {0};
    epd_advertising_t compact = {0};
    void *adv = reference ? (void *)&sdk : (void *)&compact;
    uint32_t (*start)(void *) = reference ? sdk_start : compact_start;
    void (*receive)(const ble_evt_t *, void *) = reference ? ble_advertising_on_ble_evt
                                                         : epd_advertising_on_ble_evt;
    ble_evt_t event = {0};
    reset_stubs();
    if (reference) sdk_init(&sdk, &vendor_uuid);
    else assert(compact_init(&compact, &vendor_uuid) == NRF_SUCCESS);
    assert(start(adv) == NRF_SUCCESS);
    assert(start_calls == 1 && configured_data == (reference ? &sdk.adv_data : &compact.adv_data));
    assert(configured_params.interval == 400 && configured_params.duration == (0));
    assert(configured_params.properties.type == BLE_GAP_ADV_TYPE_CONNECTABLE_SCANNABLE_UNDIRECTED);
    assert(events[event_count - 1] == BLE_ADV_EVT_FAST);

    /* Unrelated disconnects must not restart the advertising set. */
    event.header.evt_id = BLE_GAP_EVT_DISCONNECTED;
    event.evt.gap_evt.conn_handle = 6;
    receive(&event, adv);
    assert(start_calls == 1);
    event.header.evt_id = BLE_GAP_EVT_CONNECTED;
    event.evt.gap_evt.conn_handle = 7;
    event.evt.gap_evt.params.connected.role = BLE_GAP_ROLE_PERIPH;
    receive(&event, adv);
    if (reference) assert(sdk.current_slave_link_conn_handle == 7);
    event.header.evt_id = BLE_GAP_EVT_DISCONNECTED;
    receive(&event, adv);
    assert(start_calls == 1U && (reference ? sdk.adv_mode_current : compact.adv_mode_current) == BLE_ADV_MODE_FAST);

    event.header.evt_id = BLE_GAP_EVT_ADV_SET_TERMINATED;
    event.evt.gap_evt.params.adv_set_terminated.reason = 0;
    unsigned before_termination = event_count;
    receive(&event, adv);
    assert(event_count == before_termination && (reference ? sdk.adv_mode_current : compact.adv_mode_current) == BLE_ADV_MODE_FAST);
    event.evt.gap_evt.params.adv_set_terminated.reason = BLE_GAP_EVT_ADV_SET_TERMINATED_REASON_TIMEOUT;
    receive(&event, adv);
    assert((reference ? sdk.adv_mode_current : compact.adv_mode_current) == BLE_ADV_MODE_IDLE);
    assert(events[event_count - 1] == BLE_ADV_EVT_IDLE);

    /* Main must decide whether to restart, even across a DFU disconnect. */
    unsigned starts_before_dfu = start_calls;
    event.header.evt_id = BLE_GAP_EVT_CONNECTED;
    event.evt.gap_evt.params.connected.role = BLE_GAP_ROLE_PERIPH;
    receive(&event, adv);
    event.header.evt_id = BLE_GAP_EVT_DISCONNECTED;
    receive(&event, adv);
    assert(start_calls == starts_before_dfu);

    /* Lite's configured interval and infinite timeout take effect on restart. */
    sdk.adv_modes_config.ble_adv_fast_interval = compact.interval = 1600U;
    sdk.adv_modes_config.ble_adv_fast_timeout = compact.timeout = 0;
    assert(start(adv) == NRF_SUCCESS);
    assert(configured_params.interval == 1600U && configured_params.duration == 0U);
    unsigned before_failure = event_count;
    configure_error = NRF_ERROR_BUSY;
    assert(start(adv) == NRF_ERROR_BUSY && event_count == before_failure);
    configure_error = 0;
    start_error = NRF_ERROR_INVALID_STATE;
    assert(start(adv) == NRF_ERROR_INVALID_STATE && event_count == before_failure);
    start_error = 0;

    event.header.evt_id = BLE_GAP_EVT_ADV_SET_TERMINATED;
    event.evt.gap_evt.params.adv_set_terminated.reason = BLE_GAP_EVT_ADV_SET_TERMINATED_REASON_LIMIT_REACHED;
    receive(&event, adv);
    assert((reference ? sdk.adv_mode_current : compact.adv_mode_current) == BLE_ADV_MODE_IDLE && events[event_count - 1] == BLE_ADV_EVT_IDLE);

    /* An unrelated disconnect never starts the radio, even with a pending error. */
    event.header.evt_id = BLE_GAP_EVT_DISCONNECTED;
    start_error = NRF_ERROR_BUSY;
    unsigned before_disconnect = start_calls;
    receive(&event, adv);
    assert(start_calls == before_disconnect);
    start_error = 0;

    sdk.evt_handler = compact.evt_handler = NULL;
    before_failure = event_count;
    assert(start(adv) == NRF_SUCCESS && event_count == before_failure);
    event.header.evt_id = BLE_GAP_EVT_ADV_SET_TERMINATED;
    event.evt.gap_evt.params.adv_set_terminated.reason = BLE_GAP_EVT_ADV_SET_TERMINATED_REASON_TIMEOUT;
    receive(&event, adv);
    assert((reference ? sdk.adv_mode_current : compact.adv_mode_current) == BLE_ADV_MODE_IDLE && event_count == before_failure);
}

static void compare_sdk_lifecycle(void)
{
    static observation_t expected[64];
    lifecycle(true);
    unsigned expected_count = observation_count;
    memcpy(expected, observations, sizeof(expected));
    lifecycle(false);
    assert(observation_count == expected_count);
    assert(memcmp(observations, expected, observation_count * sizeof(observations[0])) == 0);
}

int main(void)
{
    const ble_uuid_t standard_uuid = {0x180f, BLE_UUID_TYPE_BLE};
    const unsigned lengths[] = {0, 1, 7, 13, 25, 26, 27, 31, 248};
    for (unsigned i = 0; i < sizeof(lengths) / sizeof(lengths[0]); ++i) {
        compare_sdk(lengths[i], &vendor_uuid);
        compare_sdk(lengths[i], &standard_uuid);
    }
    failures();
    assert(epd_advertising_start(NULL) == NRF_ERROR_NULL);
    epd_advertising_t uninitialized = {0};
    assert(epd_advertising_start(&uninitialized) == NRF_ERROR_INVALID_STATE);
    compare_sdk_lifecycle();
    puts("advertising: SDK payload/parameter/call equivalence, failures, reconnect, timeout and DFU OK");
    return 0;
}
