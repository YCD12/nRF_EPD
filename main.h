#include <stdint.h>
#include <stdbool.h>

uint32_t app_uptime_seconds(void);
void app_clock_probe(uint8_t *payload, uint8_t with_id);
uint32_t app_uptime_128hz(void);
uint32_t timestamp(void);
bool app_time_valid(void); /* Full wall-clock validity after first sync. */
void set_timestamp(uint32_t timestamp);
void sleep_mode_enter(void);
/* Full defers the BLE reset request until the current scheduled work finishes. */
void app_request_reset(void);
void app_feed_wdt(void);
/* Full advertising uses the configured value on the next start. */
void app_set_advertising_interval(uint16_t interval);
uint16_t app_applied_advertising_interval(void);
uint32_t app_applied_advertising_policy(void);
/* Lite only; stops accepting new writes while persistent state drains. */
bool app_shutdown_pending(void);
#ifndef BLE_LOG_REDIRECT_ALL_NRF_LOG
#define BLE_LOG_REDIRECT_ALL_NRF_LOG 0
#endif

#if BLE_LOG_REDIRECT_ALL_NRF_LOG
void ble_log(const char *format, ...);
void ble_log_hexdump(const void *p_data, uint16_t len);
#else
#define ble_log(...) do { } while(0)
#define ble_log_hexdump(...) do { } while(0)
#endif
uint32_t get_reset_reason(void);
