#ifndef LITE_TIME_H
#define LITE_TIME_H
#include <stdbool.h>
#include <stdint.h>
uint32_t lite_time_boot(bool power_on);
bool lite_time_valid(void);
bool lite_time_has_date(void);
void lite_time_sync(uint32_t local_epoch,uint8_t source,uint32_t uptime);
void lite_time_refreshed(uint32_t local_epoch);
void lite_time_process(uint32_t local_epoch,uint32_t uptime);
/* Main-only: expedite an eligible anchor before shutdown without bypassing
 * same-day wear limits. New admission is best-effort for 10 seconds; a failed
 * write is not retried during shutdown. Accepted I/O always drains to its SOC
 * event, even beyond the admission deadline. No persistence ACK is implied. */
void lite_time_prepare_shutdown(uint32_t local_epoch,uint32_t uptime);
bool lite_time_shutdown_ready(uint32_t local_epoch,uint32_t uptime);
void lite_time_status(uint8_t *packet,uint8_t token);
uint16_t lite_time_generation(void);
#endif
