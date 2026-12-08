#ifndef LITE_STORE_H
#define LITE_STORE_H
#include <stdbool.h>
#include <stdint.h>
#define LITE_STORE_PAGE 4096U
#define LITE_IDLE_CONFIG_TYPE 5U  /* Tagged setting in the reserved metadata slot. */
#define LITE_CALENDAR_TYPE 8U
#define LITE_CALENDAR_MAX_YEARS 16U
/* Two little-endian year bounds, then seven bytes per year including the preceding year. */
#define LITE_CALENDAR_MAX (4U + 7U * (LITE_CALENDAR_MAX_YEARS + 1U))
#define LITE_ANNO_TYPE 6U
#define LITE_TODO_TYPE 7U
#define LITE_TODO_MAX 1548U
#define LITE_TODO_MAX_RECORDS 8U
#define LITE_STORE_MAX LITE_TODO_MAX
#if defined(EPD_PROFILE_SSD1619_420)
#define LITE_STORE_TODO_FOOTER 0
#define LITE_LEGACY_TYPES LITE_TODO_TYPE
#define LITE_ANNO_MAX 1048U
#define LITE_ANNO_SNAPSHOT_BYTES (20U + LITE_ANNO_MAX)
#else
#define LITE_STORE_TODO_FOOTER 1
#define LITE_LEGACY_TYPES 5U
#define LITE_ANNO_MAX 260U
#define LITE_ANNO_SNAPSHOT_BYTES (20U + LITE_ANNO_MAX)
#endif
#define LITE_PERSONAL_SNAPSHOT_BYTES (20U + LITE_TODO_MAX + LITE_ANNO_SNAPSHOT_BYTES)
#define LITE_LEGACY_SNAPSHOT_BYTES (36U + 28U + 32U + 768U + 28U)
/* Aligned records: config, broadcast, date anchor, annual HOL1, format metadata,
 * calendar calculation tables and optional personal data.
 * Compaction must leave room for the complete latest snapshot and slack. */
#define LITE_STORE_SNAPSHOT_BYTES (LITE_LEGACY_SNAPSHOT_BYTES + 20U + \
    ((LITE_CALENDAR_MAX + 3U) & ~3U) + LITE_PERSONAL_SNAPSHOT_BYTES)
#define LITE_STORE_COMPACTION_SLACK 384U
typedef char lite_store_snapshot_fits_page[
    (16U + LITE_STORE_SNAPSHOT_BYTES + LITE_STORE_COMPACTION_SLACK <= LITE_STORE_PAGE) ? 1 : -1];
/* main-context API. I/O returns 0=accepted, 1=busy, 2=failed. Accepted I/O
 * completes only through lite_store_event(); source bytes stay immutable. */
typedef struct {
    const uint8_t *memory;
    unsigned (*write)(uint32_t offset, const uint32_t *data, uint32_t words);
    unsigned (*erase)(uint32_t page);
} lite_store_io_t;
void lite_store_init(const lite_store_io_t *io);
/* Rewrite older records into the rollback-compatible format when needed. */
bool lite_store_migrate(void);
bool lite_store_read(uint8_t type, void *data, uint16_t capacity,
                     uint16_t *length, uint32_t *revision, uint32_t *crc);
bool lite_store_write(uint8_t type, const void *data, uint16_t length);
/* Main-only upload lease. No other write may reuse staging until release or
 * write(type, leased_pointer, length). Never retain a view across process(). */
uint8_t *lite_store_stage_acquire(void);
void lite_store_stage_release(void);
/* Payload view valid until process() runs. Use lite_store_read for configuration. */
const uint8_t *lite_store_view(uint8_t type, uint16_t *length, uint32_t *revision, uint32_t *crc);
void lite_store_process(void);
void lite_store_event(bool success);
bool lite_store_busy(void);
bool lite_store_take_result(uint8_t *type, bool *success, uint32_t *revision, uint32_t *crc);
#endif
