#include "EPD_config.h"
#include "persistent_record.h"
#include "resource_layout.h"
#include "fm25q04b.h"
#include "app_util_platform.h"
#include "epd_ext_protocol.h"
#include "main.h"
#include "adv_schedule.h"
#define BLE_POLICY_TAG 0xA5000000UL
#include <string.h>

#define EPD_CONFIG_RECORD_MAGIC 0x31435045UL /* EPC1 */
#include "clock_calibration.h"
#define BLE_DEFAULTS { EPD_FULL_ADV_INTERVAL, 0U, 0U, APP_CLOCK_CALIBRATION_PPM }
#define BLE_SETTINGS_MAGIC 0x31454C42UL /* BLE1 */

/* BLE handlers may replace the requested value while main is writing. The
 * snapshot remains immutable for the complete erase/program/commit cycle. */
static epd_config_t m_requested, m_snapshot, m_committed;
static volatile bool m_pending, m_busy, m_clear, m_clear_done, m_result_pending, m_read_pending;
static bool m_committed_valid;
static uint8_t m_attempts, m_result;
static uint32_t m_due, m_revision, m_data_crc;
static epd_ble_settings_t m_ble = BLE_DEFAULTS;

epd_ble_settings_t epd_config_ble_settings(void) { return m_ble; }

static void apply_ble_settings(epd_ble_settings_t settings)
{
    m_ble = settings;
    app_clock_apply_ppm(settings.clock_ppm);
    app_set_advertising_interval(settings.interval);
}

static rs_result_t load_ble_settings(epd_ble_settings_t *settings)
{
    uint8_t tail_bytes[RS_CONFIG_TAIL_SIZE];
    uint8_t *data = tail_bytes + 8;
    rs_result_t result = resource_store_read_config_tail(tail_bytes);
    if (result != RS_OK) return result;
    int16_t ppm = (int16_t)resource_decode_u16(tail_bytes + 2);
    if (tail_bytes[0] == 'P' && tail_bytes[1] == 'M' && clock_ppm_valid(ppm) &&
        resource_get_u32(tail_bytes + 4) == persistent_record_data_crc(tail_bytes, 4U))
        settings->clock_ppm = ppm;
    uint16_t interval = resource_decode_u16(data + 4);
    uint32_t tag = resource_get_u32(data);
    uint32_t policy = tag == BLE_SETTINGS_MAGIC ? 0U : tag & 0xffffffU;
    if ((tag == BLE_SETTINGS_MAGIC || (tag >> 24) == (BLE_POLICY_TAG >> 24)) &&
        adv_policy_valid(policy) && policy != 1U &&
        resource_get_u32(data + 8) == persistent_record_data_crc(data, 8U) &&
        interval >= EPD_ADV_INTERVAL_MIN && interval <= EPD_ADV_INTERVAL_MAX) {
        settings->adv_policy = policy;
        settings->interval = interval;
        settings->idle_timeout = resource_decode_u16(data + 6);
    }
    return RS_OK;
}

static rs_result_t save_config(const epd_config_t *config, epd_ble_settings_t settings)
{
    uint8_t tail_bytes[RS_CONFIG_TAIL_SIZE];
    uint8_t *data = tail_bytes + 8;
    const uint8_t *tail = NULL;
    if (config && (settings.interval != EPD_FULL_ADV_INTERVAL || settings.idle_timeout != 0U ||
                   settings.adv_policy || settings.clock_ppm != APP_CLOCK_CALIBRATION_PPM)) {
        memset(tail_bytes, 0xFF, 8);
        if (settings.clock_ppm != APP_CLOCK_CALIBRATION_PPM) {
            tail_bytes[0] = 'P'; tail_bytes[1] = 'M';
            tail_bytes[2] = (uint8_t)settings.clock_ppm;
            tail_bytes[3] = (uint8_t)((uint16_t)settings.clock_ppm >> 8);
            resource_put_u32(tail_bytes + 4, persistent_record_data_crc(tail_bytes, 4U));
        }
        resource_put_u32(data, settings.adv_policy ? BLE_POLICY_TAG | settings.adv_policy : BLE_SETTINGS_MAGIC);
        resource_put_u32(data + 4, (uint32_t)settings.idle_timeout << 16 | settings.interval);
        resource_put_u32(data + 8, persistent_record_data_crc(data, 8U));
        tail = tail_bytes;
    }
    persistent_record_info_t info;
    rs_result_t result = persistent_record_save_config(EPD_CONFIG_RECORD_MAGIC, config,
                                                       config ? sizeof(*config) : 0U, tail, &info);
    if (result == RS_OK) {
        m_committed_valid = config != NULL;
        m_revision = info.revision;
        m_data_crc = info.data_crc;
    } else if (result != RS_BUSY) {
        /* A failed single-copy write may already have erased the old record. */
        m_committed_valid = false;
    }
    return result;
}

uint8_t epd_config_save_ble_settings(epd_ble_settings_t settings, uint32_t *revision)
{
    if (!clock_ppm_valid(settings.clock_ppm)) return RS_INVALID;
    if (epd_config_busy() || m_read_pending) return RS_BUSY;
    if (!m_committed_valid || settings.interval != m_ble.interval ||
        settings.clock_ppm != m_ble.clock_ppm ||
        settings.adv_policy != m_ble.adv_policy || settings.idle_timeout != m_ble.idle_timeout) {
        rs_result_t result = save_config(&m_committed, settings);
        if (result != RS_OK) return result;
        apply_ble_settings(settings);
    }
    *revision = m_revision;
    return RS_OK;
}

uint32_t epd_config_init(epd_config_t *cfg)
{
    (void)cfg;
    m_pending = m_busy = m_clear = m_clear_done = m_result_pending = false;
    m_read_pending = false;
    m_committed_valid = false;
    memset(&m_committed, 0xFF, sizeof(m_committed));
    apply_ble_settings((epd_ble_settings_t)BLE_DEFAULTS);
    m_attempts = 0U;
    m_due = 0U;
    /* Resource damage must not prevent BLE recovery from starting. */
    (void)fm25q04b_init();
    return 0U;
}

void epd_config_read(epd_config_t *cfg)
{
    persistent_record_info_t info;
    rs_result_t result = persistent_record_load(RS_PART_EPD_CONFIG, EPD_CONFIG_RECORD_MAGIC,
                                               cfg, sizeof(*cfg), &info);
    epd_ble_settings_t settings = BLE_DEFAULTS;
    bool valid = result == RS_OK && info.length == sizeof(*cfg);
    if (valid) result = load_ble_settings(&settings);
    else {
        memset(cfg, 0xFF, sizeof(*cfg));
        info.revision = 0U;
        info.data_crc = 0U;
    }
    m_revision = info.revision;
    m_data_crc = info.data_crc;
    bool retry = result == RS_IO || result == RS_BUSY;
    m_read_pending = retry;
    if (valid || !retry) memcpy(&m_committed, cfg, sizeof(*cfg));
    m_committed_valid = valid;
    if (retry) m_due = app_uptime_seconds() + 1U;
    else apply_ble_settings(settings);
}

bool epd_config_read_pending(void) { return m_read_pending; }

bool epd_config_retry_read(epd_config_t *cfg)
{
    if (!m_read_pending || m_busy || m_pending || m_clear ||
        (int32_t)(app_uptime_seconds() - m_due) < 0) return false;
    epd_config_read(cfg);
    return !m_read_pending;
}

void epd_config_write(epd_config_t *cfg)
{
    if (cfg == NULL) return;
    CRITICAL_REGION_ENTER();
    if (!m_clear) {
        m_read_pending = false; /* An explicit new setting wins over boot recovery. */
        m_requested = *cfg;
        m_pending = true;
    }
    CRITICAL_REGION_EXIT();
}

void epd_config_clear(epd_config_t *cfg)
{
    (void)cfg;
    CRITICAL_REGION_ENTER();
    m_read_pending = false;
    m_clear = true;
    m_clear_done = false;
    m_pending = false;
    m_attempts = 0U;
    CRITICAL_REGION_EXIT();
}

bool epd_config_clear_complete(void) { return m_clear_done; }

bool epd_config_busy(void) { return m_busy || m_pending || m_clear; }

bool epd_config_is_saved(const epd_config_t *cfg)
{
    return !epd_config_busy() && m_committed_valid && cfg != NULL &&
           memcmp(cfg, &m_committed, sizeof(*cfg)) == 0;
}

static void publish_result(rs_result_t result)
{
    m_result = (uint8_t)result;
    m_result_pending = true;
}

bool epd_config_take_save_result(uint8_t *result, uint32_t *revision, uint32_t *data_crc)
{
    if (!m_result_pending || result == NULL || revision == NULL || data_crc == NULL) return false;
    CRITICAL_REGION_ENTER();
    *result = m_result;
    *revision = m_revision;
    *data_crc = m_data_crc;
    m_result_pending = false;
    CRITICAL_REGION_EXIT();
    return true;
}

void epd_config_process(void)
{
    bool clearing, start = false;
    uint32_t now = app_uptime_seconds();
    if (m_busy || m_clear_done || (int32_t)(now - m_due) < 0) return;

    CRITICAL_REGION_ENTER();
    clearing = m_clear;
    if (clearing || m_pending) {
        if (!clearing) m_snapshot = m_requested;
        m_pending = false;
        m_busy = true;
        start = true;
    }
    CRITICAL_REGION_EXIT();
    if (!start) return;

    if (!clearing && m_committed_valid &&
        memcmp(&m_snapshot, &m_committed, sizeof(m_snapshot)) == 0) {
        m_busy = false;
        m_attempts = 0U;
        publish_result(RS_OK);
        return;
    }

    rs_result_t r = save_config(clearing ? NULL : &m_snapshot, m_ble);
    if (r == RS_OK) {
        m_attempts = 0U;
        if (clearing) {
            m_clear_done = true;
            m_clear = false;
        } else {
            m_committed = m_snapshot;
        }
        m_busy = false;
        publish_result(r);
        return;
    }
    m_busy = false;
    if (r == RS_BUSY || ++m_attempts <= 3U) {
        m_due = now + 1U;
        if (!clearing) m_pending = true;
        return;
    }
    m_attempts = 0U;
    if (clearing) m_clear = false;
    m_revision = 0U;
    m_data_crc = clearing ? 0U : persistent_record_data_crc(&m_snapshot, sizeof(m_snapshot));
    publish_result(r);
}

bool epd_config_empty(epd_config_t *cfg)
{
    for (size_t i = 0; i < sizeof(*cfg); i++)
        if (((uint8_t *)cfg)[i] != 0xFFU) return false;
    return true;
}
