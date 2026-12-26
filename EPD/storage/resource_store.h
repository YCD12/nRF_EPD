#ifndef RESOURCE_STORE_H
#define RESOURCE_STORE_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define RS_HEADER_SIZE 32U
#define RS_ENTRY_SIZE 16U
#define RS_MAX_PARTITIONS 32U
#define RS_MAGIC 0x31535245UL /* ERS1, explicitly little endian */
#define RS_COMMIT 0xA55AC33CUL
#define RS_ABI 1U
#define RS_CONFIG_TAIL_SIZE 20U /* 8 B clock calibration before the legacy 12 B BLE tail */

typedef enum {
    RS_OK, RS_INVALID, RS_BUSY, RS_CRC, RS_NOT_FOUND, RS_IO,
    RS_INCOMPATIBLE, RS_WRITE_PROTECTED
} rs_result_t;

typedef struct {
    /* ERS1 entry order. Use named fields for initializers. */
    uint16_t id, type;
    uint32_t offset, size;
    uint16_t schema, flags;
} rs_partition_t;

typedef struct {
    uint32_t revision, length, crc32;
} rs_package_info_t;

/* All store APIs run in main context. Mount/read never write or format Flash. */
rs_result_t resource_store_mount(void);
rs_result_t resource_store_ensure_mounted(void);
rs_result_t resource_store_find(uint16_t id, rs_partition_t *partition);
rs_result_t resource_store_info(uint16_t id, rs_package_info_t *info);
/* Verify the complete payload and return metadata from the same header read.
 * With non-NULL info, failures clear it and invalidate the previous read cache. */
rs_result_t resource_store_open_info(uint16_t id, rs_package_info_t *info);
rs_result_t resource_store_open(uint16_t id, uint32_t *length);
rs_result_t resource_store_read(uint16_t id, uint32_t offset, void *data, size_t length);
/* Main-context rendering transaction: retry an unavailable table once per frame.
 * Failed payload reads, transient mount/open failures or active updates prevent
 * frame commit. Missing packages permit NO DATA. */
void resource_store_render_begin(void);
bool resource_store_render_valid(void);
/* Physical reads used by the resource validators share the I/O error latch. */
rs_result_t resource_store_read_flash(uint32_t address, void *data, size_t length);
bool resource_store_io_failed(void);
/* Table (ID 1) is repairable at the fixed locator even when mount fails.
 * Updates require callers to enter an exclusive resource-write session first. */
rs_result_t resource_store_begin(uint16_t id, uint32_t length, uint32_t crc, uint32_t revision);
/* Erase one aligned 4 KiB sector and verify it. ID 0 addresses the whole chip;
 * other IDs use a relative offset in the freshly validated partition. */
rs_result_t resource_store_erase(uint16_t id, uint32_t offset);
rs_result_t resource_store_write(uint32_t offset, const uint8_t *data, size_t length);
/* Buffered DATA reports accepted bytes separately; full/final pages are durable. */
rs_result_t resource_store_buffered_write(uint32_t offset, const uint8_t *data, size_t length);
/* Read after loading the config package. The cached package locates the tail. */
rs_result_t resource_store_read_config_tail(uint8_t data[RS_CONFIG_TAIL_SIZE]);
/* Write independently checked data outside the legacy config package payload. */
rs_result_t resource_store_write_config_tail(const uint8_t data[RS_CONFIG_TAIL_SIZE]);
rs_result_t resource_store_commit(void);
void resource_store_abort(void);
uint16_t resource_store_active(void);
uint32_t resource_store_received(void);
uint32_t resource_store_accepted(void);
uint32_t resource_crc32(uint32_t crc, const uint8_t *data, size_t length);
/* Validate a physical Flash range using a bounded page-sized scratch buffer. */
rs_result_t resource_crc32_flash(uint32_t address, uint32_t length, uint32_t expected);
/* Resource fields are little-endian and may be unaligned. Allow the ARM
 * compiler to use a single load without casting a byte buffer to a word pointer. */
static inline uint16_t resource_decode_u16(const uint8_t *p)
{
#if defined(__GNUC__) && defined(__ARMEL__) && defined(__ARM_FEATURE_UNALIGNED)
    uint16_t value;
    __builtin_memcpy(&value, p, sizeof(value));
    return value;
#else
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
#endif
}

static inline uint32_t resource_decode_u32(const uint8_t *p)
{
#if defined(__GNUC__) && defined(__ARMEL__) && defined(__ARM_FEATURE_UNALIGNED)
    uint32_t value;
    __builtin_memcpy(&value, p, sizeof(value));
    return value;
#else
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) |
           ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
#endif
}

static inline void resource_encode_u32(uint8_t *p, uint32_t value)
{
#if defined(__GNUC__) && defined(__ARMEL__) && defined(__ARM_FEATURE_UNALIGNED)
    __builtin_memcpy(p, &value, sizeof(value));
#else
    for (unsigned i = 0; i < 4U; ++i) p[i] = (uint8_t)(value >> (8U * i));
#endif
}

static inline bool resource_text_terminated(const char *text, size_t length)
{
    while (length--) {
        if (*text++ == '\0') return true;
    }
    return false;
}

uint32_t resource_get_u32(const uint8_t *p);
void resource_put_u32(uint8_t *p, uint32_t value);

#endif
