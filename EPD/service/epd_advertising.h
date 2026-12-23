#ifndef EPD_ADVERTISING_H
#define EPD_ADVERTISING_H

#include "ble_advertising.h"

/* SoftDevice retains both payloads. They never change while advertising, so
 * one persistent pair suffices. The scan response is one AD header + UUID. */
typedef struct {
    ble_gap_adv_params_t adv_params;
    ble_gap_adv_data_t adv_data;
    ble_adv_evt_handler_t evt_handler;
    uint32_t interval;
    uint16_t timeout;
    uint8_t conn_cfg_tag;
    uint8_t adv_handle;
    volatile uint8_t adv_mode_current; /* GAP events and main share this state. */
    bool initialized;
    uint8_t name_data[BLE_GAP_ADV_SET_DATA_SIZE_MAX];
    uint8_t service_data[2 + 16];
} epd_advertising_t;

/* Initialize a zeroed instance. Only main restarts after a disconnect. */
uint32_t epd_advertising_init(epd_advertising_t *advertising,
                             const ble_uuid_t *service_uuid,
                             uint32_t interval, uint16_t timeout,
                             uint8_t conn_cfg_tag,
                             ble_adv_evt_handler_t handler);

uint32_t epd_advertising_start(epd_advertising_t *advertising);
void epd_advertising_on_ble_evt(const ble_evt_t *event, void *context);

#endif
