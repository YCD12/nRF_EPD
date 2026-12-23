#include "resource_store.h"
#include "resource_layout.h"
#include "fm25q04b.h"
#include <string.h>

/* Only metadata is cached; payloads remain on SPI Flash. */
static uint16_t m_count;
static uint8_t m_render_errors;
#define RENDER_ERROR_OTHER 1U
#define RENDER_ERROR_IO    2U
static struct {
    uint32_t offset;
    uint32_t length;
    uint16_t id; /* Zero denotes an empty cache. */
} m_read_cache;
/* Mount excludes active updates. Commit validates only after the last
 * buffered page has been programmed, so the two uses never overlap. */
typedef struct {
    uint16_t id;
    uint8_t first, end;
} partition_span_t;
#if RS_CAPACITY / RS_SECTOR_SIZE > 255
#error Partition sector indices must fit in one byte
#endif
static struct {
    uint32_t base;
    uint32_t length, crc, revision, received, erased_end;
    uint16_t active;
    uint16_t buffered;
    uint8_t write_mode;
    union {
        uint8_t page[FM25Q04B_PAGE_SIZE];
        partition_span_t spans[RS_MAX_PARTITIONS];
    } scratch;
    bool failed;
} m_update;

uint32_t resource_get_u32(const uint8_t *p)
{
    return resource_decode_u32(p);
}

void resource_put_u32(uint8_t *p, uint32_t v)
{
    resource_encode_u32(p, v);
}

void resource_store_render_begin(void)
{
    m_render_errors = 0U;
    /* A failed STATUS/config mount clears the table while consumers may still
     * cache their validated metadata. Retry once per frame, never per glyph.
     * Mount still rejects invalid tables and active updates, so an old mapping
     * cannot survive table replacement or a maintenance transaction. */
    (void)resource_store_ensure_mounted();
}
bool resource_store_render_valid(void) { return m_render_errors == 0U; }
bool resource_store_io_failed(void) { return (m_render_errors & RENDER_ERROR_IO) != 0U; }

static rs_result_t render_error(rs_result_t result)
{
    m_render_errors |= RENDER_ERROR_OTHER;
    return result;
}

rs_result_t resource_store_read_flash(uint32_t address, void *data, size_t length)
{
    if (fm25q04b_read(address, data, length) == NRF_SUCCESS) return RS_OK;
    m_render_errors |= RENDER_ERROR_IO;
    return RS_IO;
}

static rs_result_t entry_read(unsigned index, rs_partition_t *p)
{
#if defined(__ARMEL__) || (defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__)
    /* ERS1 entries are little-endian. Read straight into an aligned object. */
    typedef char entry_layout_check[
        sizeof(*p) == RS_ENTRY_SIZE && offsetof(rs_partition_t, type) == 2 &&
        offsetof(rs_partition_t, offset) == 4 && offsetof(rs_partition_t, size) == 8 &&
        offsetof(rs_partition_t, schema) == 12 && offsetof(rs_partition_t, flags) == 14 ? 1 : -1];
    (void)sizeof(entry_layout_check);
    return resource_store_read_flash(RS_HEADER_SIZE + index * RS_ENTRY_SIZE, p, sizeof(*p));
#else
    uint8_t b[RS_ENTRY_SIZE];
    rs_result_t r = resource_store_read_flash(RS_HEADER_SIZE + index * RS_ENTRY_SIZE, b, sizeof(b));
    if (r != RS_OK) return r;
    p->id = resource_decode_u16(b);
    p->type = resource_decode_u16(b + 2);
    p->offset = resource_get_u32(b + 4);
    p->size = resource_get_u32(b + 8);
    p->schema = resource_decode_u16(b + 12);
    p->flags = resource_decode_u16(b + 14);
    return RS_OK;
#endif
}

static bool table_length_valid(uint32_t length)
{
    /* Unsigned subtraction rejects zero as well as oversized tables. */
    return length % RS_ENTRY_SIZE == 0U && length - 1U < RS_MAX_PARTITIONS * RS_ENTRY_SIZE;
}

static rs_result_t table_validate(uint32_t length)
{
    if (!table_length_valid(length))
        return RS_INVALID;
    bool locator = false;
    for (unsigned i = 0; i < length / RS_ENTRY_SIZE; ++i) {
        rs_partition_t p;
        if (entry_read(i, &p) != RS_OK) return RS_IO;
        if (!p.id || !p.type || p.schema != RS_ABI || p.flags || !p.size ||
            (p.offset | p.size) % RS_SECTOR_SIZE ||
            p.offset >= RS_CAPACITY || p.size > RS_CAPACITY - p.offset)
            return RS_INVALID;
        if (p.id == RS_PART_PARTITION_TABLE) {
            if (p.type != RS_PART_PARTITION_TABLE || p.offset || p.size != RS_SECTOR_SIZE)
                return RS_INVALID;
            locator = true;
        }
        unsigned first = p.offset / RS_SECTOR_SIZE;
        unsigned end = first + p.size / RS_SECTOR_SIZE;
        partition_span_t *spans = m_update.scratch.spans;
        for (unsigned j = 0; j < i; ++j) {
            if (p.id == spans[j].id || (first < spans[j].end && spans[j].first < end))
                return RS_INVALID;
        }
        spans[i] = (partition_span_t){p.id, first, end};
    }
    return locator ? RS_OK : RS_INVALID;
}

static rs_result_t header_read(const rs_partition_t *p, uint8_t *b)
{
    if (resource_store_read_flash(p->offset, b, RS_HEADER_SIZE) != RS_OK) return RS_IO;
    if (resource_get_u32(b) != RS_MAGIC || resource_get_u32(b + 28) != RS_COMMIT)
        return RS_NOT_FOUND;
    if (resource_get_u32(b + 4) != ((uint32_t)RS_ABI << 16 | p->id) ||
        resource_get_u32(b + 20) != RS_CAPACITY)
        return RS_INCOMPATIBLE;
    if ((resource_crc32(UINT32_MAX, b, 24) ^ UINT32_MAX) != resource_get_u32(b + 24))
        return RS_CRC;
    uint32_t n = resource_get_u32(b + 12);
    if (!n || n > p->size - RS_HEADER_SIZE) return RS_INVALID;
    return RS_OK;
}

static rs_result_t package_header(uint16_t id, rs_partition_t *partition, uint8_t *header)
{
    rs_result_t r = resource_store_find(id, partition);
    return r == RS_OK ? header_read(partition, header) : r;
}

static void cache_package(uint16_t id, uint32_t offset, uint32_t length)
{
    m_read_cache.offset = offset;
    m_read_cache.length = length;
    m_read_cache.id = id;
}

rs_result_t resource_store_mount(void)
{
    uint8_t b[RS_HEADER_SIZE];
    rs_partition_t table = {.id = RS_PART_PARTITION_TABLE, .type = RS_PART_PARTITION_TABLE,
                            .size = RS_SECTOR_SIZE, .schema = RS_ABI};
    if (m_update.active) return render_error(RS_BUSY);
    m_count = 0;
    m_read_cache.id = 0U;
    rs_result_t r = header_read(&table, b);
    if (r == RS_OK) r = resource_crc32_flash(RS_HEADER_SIZE, resource_get_u32(b + 12), resource_get_u32(b + 16));
    if (r == RS_OK) r = table_validate(resource_get_u32(b + 12));
    if (r == RS_OK) m_count = resource_get_u32(b + 12) / RS_ENTRY_SIZE;
    return r;
}

rs_result_t resource_store_ensure_mounted(void)
{
    return m_count && !m_update.active ? RS_OK : resource_store_mount();
}

rs_result_t resource_store_find(uint16_t id, rs_partition_t *p)
{
    if (!p) return RS_INVALID;
    for (unsigned i = 0; i < m_count; ++i) {
        if (entry_read(i, p) != RS_OK) return RS_IO;
        if (p->id == id) return RS_OK;
    }
    return RS_NOT_FOUND;
}

static rs_result_t package_info(uint16_t id, rs_package_info_t *info, bool verify)
{
    rs_partition_t p;
    uint8_t header[RS_HEADER_SIZE];
    if (!info) return RS_INVALID;
    memset(info, 0, sizeof(*info));
    /* Never retain a previously verified view when this validation fails. */
    if (verify) m_read_cache.id = 0U;
    if (m_update.active == id) return render_error(RS_BUSY);
    rs_result_t r = package_header(id, &p, header);
    if (r == RS_OK) {
        uint32_t payload_length = resource_get_u32(header + 12);
        if (verify)
            r = resource_crc32_flash(p.offset + RS_HEADER_SIZE, payload_length, resource_get_u32(header + 16));
        if (r == RS_OK) {
            if (verify) cache_package(id, p.offset, payload_length);
            info->revision = resource_get_u32(header + 8);
            info->length = payload_length;
            info->crc32 = resource_get_u32(header + 16);
        }
    }
    return r;
}

rs_result_t resource_store_info(uint16_t id, rs_package_info_t *info)
{
    return package_info(id, info, false);
}

rs_result_t resource_store_open_info(uint16_t id, rs_package_info_t *info)
{
    return package_info(id, info, true);
}

rs_result_t resource_store_open(uint16_t id, uint32_t *length)
{
    rs_package_info_t info;
    if (!length) return RS_INVALID;
    rs_result_t r = resource_store_open_info(id, &info);
    *length = info.length;
    return r;
}

rs_result_t resource_store_read(uint16_t id, uint32_t offset, void *data, size_t length)
{
    if ((!data && length) || m_update.active == id) return render_error(RS_INVALID);
    bool cached = id != 0U && m_read_cache.id == id;
    uint32_t base = m_read_cache.offset, payload_length = m_read_cache.length;
    if (!cached) {
        rs_partition_t p;
        uint8_t header[RS_HEADER_SIZE];
        rs_result_t r = package_header(id, &p, header);
        if (r != RS_OK) return render_error(r);
        base = p.offset;
        payload_length = resource_get_u32(header + 12);
    }
    if (offset > payload_length || length > payload_length - offset)
        return render_error(RS_INVALID);
    /* Cache only validated metadata. Consumers must still open (full CRC)
     * once before using a package; a cache hit never bypasses open(). */
    if (!cached) cache_package(id, base, payload_length);
    return resource_store_read_flash(base + RS_HEADER_SIZE + offset, data, length);
}

static rs_result_t fail_io(void)
{
    m_update.failed = true;
    return RS_IO;
}

rs_result_t resource_store_erase(uint16_t id, uint32_t offset)
{
    uint32_t address = 0U, size = id ? RS_SECTOR_SIZE : RS_CAPACITY;
    if (m_update.active) return RS_BUSY;
    if (id > RS_PART_PARTITION_TABLE) {
        rs_partition_t p;
        rs_result_t r = resource_store_mount();
        if (r == RS_OK) r = resource_store_find(id, &p);
        if (r != RS_OK) return r;
        address = p.offset;
        size = p.size;
    }
    if (offset % RS_SECTOR_SIZE || offset >= size) return RS_INVALID;
    m_read_cache.id = 0U;
    if (id <= RS_PART_PARTITION_TABLE) m_count = 0U;
    address += offset;
    if (fm25q04b_erase_sector(address) != NRF_SUCCESS) return RS_IO;
    /* CRC32 of 4096 erased (0xFF) bytes; verification also feeds the watchdog. */
    return resource_crc32_flash(address, RS_SECTOR_SIZE, 0xF154670AUL);
}

rs_result_t resource_store_begin(uint16_t id, uint32_t length, uint32_t crc, uint32_t revision)
{
    rs_partition_t p;
    uint8_t invalid[4] = {0}, check[4];
    if (m_update.active) return RS_BUSY;
    if (id == RS_PART_PARTITION_TABLE) {
        p = (rs_partition_t){.id = RS_PART_PARTITION_TABLE, .type = RS_PART_PARTITION_TABLE,
                            .size = RS_SECTOR_SIZE, .schema = RS_ABI};
        if (!table_length_valid(length))
            return RS_INVALID;
    } else {
        /* Revalidate the table immediately before any destructive operation. */
        rs_result_t r = resource_store_mount();
        if (r == RS_OK) r = resource_store_find(id, &p);
        if (r != RS_OK) return r;
        if (p.type == RS_PART_RESERVED || p.id == RS_PART_RESOURCE_UPDATE_STATUS)
            return RS_WRITE_PROTECTED;
    }
    if (!length || length > p.size - RS_HEADER_SIZE || p.schema != RS_ABI) return RS_INVALID;
    /* The table's repair path bypasses mount(), so invalidate every accepted
     * BEGIN before the first write, including an eventual I/O failure. */
    m_read_cache.id = 0U;
    memset(&m_update, 0, sizeof(m_update));
    m_update.base = p.offset;
    m_update.length = length;
    m_update.crc = crc;
    m_update.revision = revision;
    m_update.active = id; /* Own the target even if a subsequent write fails. */
    if (id == RS_PART_PARTITION_TABLE) m_count = 0;
    /* Invalidate BEFORE erasing anything. Readback makes ambiguous errors fail closed. */
    if (fm25q04b_write(p.offset + 28, invalid, 4) != NRF_SUCCESS ||
        resource_store_read_flash(p.offset + 28, check, 4) != RS_OK || memcmp(invalid, check, 4) ||
        fm25q04b_erase_sector(p.offset) != NRF_SUCCESS) return fail_io();
    m_update.erased_end = p.offset + RS_SECTOR_SIZE;
    return RS_OK;
}

static rs_result_t compare_received(uint32_t offset, const uint8_t *data, size_t length)
{
    uint8_t check[64];
    uint32_t durable = m_update.received - m_update.buffered;
    if (offset > m_update.received || length > m_update.received - offset) return RS_INVALID;
    while (length) {
        size_t n = length > sizeof(check) ? sizeof(check) : length;
        if (offset < durable) {
            if (n > durable - offset) n = durable - offset;
            if (resource_store_read_flash(m_update.base + RS_HEADER_SIZE + offset, check, n) != RS_OK)
                return fail_io();
            if (memcmp(check, data, n)) return RS_INVALID;
        } else if (memcmp(m_update.scratch.page + offset - durable, data, n)) return RS_INVALID;
        offset += n; data += n; length -= n;
    }
    return RS_OK;
}

static rs_result_t program_data(uint32_t offset, const uint8_t *data, size_t length)
{
    uint32_t address = m_update.base + RS_HEADER_SIZE + offset;
    while (address + length > m_update.erased_end) {
        if (fm25q04b_erase_sector(m_update.erased_end) != NRF_SUCCESS) return fail_io();
        m_update.erased_end += RS_SECTOR_SIZE;
    }
    return fm25q04b_write(address, data, length) == NRF_SUCCESS ? RS_OK : fail_io();
}

static rs_result_t write_data(uint32_t offset, const uint8_t *data, size_t length, bool buffered)
{
    if (!m_update.active || m_update.failed || !data || !length ||
        offset > m_update.length || length > m_update.length - offset) return RS_INVALID;
    uint8_t mode = buffered ? 2U : 1U;
    if (m_update.write_mode && m_update.write_mode != mode) return RS_INVALID;
    if (offset != m_update.received) return compare_received(offset, data, length);
    m_update.write_mode = mode;
    if (!buffered) {
        rs_result_t r = program_data(offset, data, length);
        if (r == RS_OK) m_update.received += length;
        return r;
    }
    /* All partition bases are sector-aligned, hence also page-aligned. */
    while (length) {
        uint32_t durable = m_update.received - m_update.buffered;
        size_t capacity = FM25Q04B_PAGE_SIZE -
            ((RS_HEADER_SIZE + durable) % FM25Q04B_PAGE_SIZE);
        size_t n = capacity - m_update.buffered;
        if (n > length) n = length;
        memcpy(m_update.scratch.page + m_update.buffered, data, n);
        m_update.buffered += n;
        m_update.received += n;
        data += n; length -= n;
        if (m_update.buffered == capacity || m_update.received == m_update.length) {
            rs_result_t r = program_data(durable, m_update.scratch.page, m_update.buffered);
            if (r != RS_OK) return r;
            m_update.buffered = 0;
        }
    }
    return RS_OK;
}

rs_result_t resource_store_write(uint32_t offset, const uint8_t *data, size_t length)
{ return write_data(offset, data, length, false); }

rs_result_t resource_store_buffered_write(uint32_t offset, const uint8_t *data, size_t length)
{ return write_data(offset, data, length, true); }

rs_result_t resource_store_read_config_tail(uint8_t data[RS_CONFIG_TAIL_SIZE])
{
    if (!data || m_read_cache.id != RS_PART_EPD_CONFIG ||
        m_read_cache.length > RS_SECTOR_SIZE - RS_HEADER_SIZE - RS_CONFIG_TAIL_SIZE) return RS_INVALID;
    return resource_store_read_flash(m_read_cache.offset + RS_SECTOR_SIZE - RS_CONFIG_TAIL_SIZE,
                      data, RS_CONFIG_TAIL_SIZE);
}

rs_result_t resource_store_write_config_tail(const uint8_t data[RS_CONFIG_TAIL_SIZE])
{
    if (!data || m_update.active != RS_PART_EPD_CONFIG || m_update.failed ||
        m_update.length > RS_SECTOR_SIZE - RS_HEADER_SIZE - RS_CONFIG_TAIL_SIZE) return RS_INVALID;
    uint8_t check[RS_CONFIG_TAIL_SIZE];
    uint32_t address = m_update.base + RS_SECTOR_SIZE - sizeof(check);
    if (fm25q04b_write(address, data, sizeof(check)) != NRF_SUCCESS ||
        resource_store_read_flash(address, check, sizeof(check)) != RS_OK) return fail_io();
    return memcmp(data, check, sizeof(check)) ? RS_CRC : RS_OK;
}

rs_result_t resource_store_commit(void)
{
    uint8_t b[RS_HEADER_SIZE], check[RS_HEADER_SIZE];
    if (!m_update.active || m_update.failed || m_update.received != m_update.length) return RS_INVALID;
    uint32_t base = m_update.base;
    rs_result_t r = resource_crc32_flash(base + RS_HEADER_SIZE, m_update.length, m_update.crc);
    if (r == RS_OK && m_update.active == RS_PART_PARTITION_TABLE) r = table_validate(m_update.length);
    if (r != RS_OK) return r;
    resource_put_u32(b, RS_MAGIC);
    resource_put_u32(b + 4, ((uint32_t)RS_ABI << 16) | m_update.active);
    resource_put_u32(b + 8, m_update.revision);
    resource_put_u32(b + 12, m_update.length);
    resource_put_u32(b + 16, m_update.crc);
    resource_put_u32(b + 20, RS_CAPACITY);
    resource_put_u32(b + 24, resource_crc32(UINT32_MAX, b, 24) ^ UINT32_MAX);
    resource_put_u32(b + 28, UINT32_MAX);
    /* Verify the entire uncommitted header before programming just the
     * commit word. Both phases require a full header readback. */
    for (unsigned offset = 0; ; offset = 28U) {
        if (fm25q04b_write(base + offset, b + offset, sizeof(b) - offset) != NRF_SUCCESS ||
            resource_store_read_flash(base, check, sizeof(check)) != RS_OK ||
            memcmp(b, check, sizeof(b))) return fail_io();
        if (offset) break;
        resource_put_u32(b + 28, RS_COMMIT);
    }
    bool table = m_update.active == RS_PART_PARTITION_TABLE;
    resource_store_abort();
    return table ? resource_store_mount() : RS_OK;
}

void resource_store_abort(void)
{
    memset(&m_update, 0, sizeof(m_update));
    m_read_cache.id = 0U;
}
uint16_t resource_store_active(void) { return m_update.active; }
uint32_t resource_store_received(void) { return m_update.received - m_update.buffered; }
uint32_t resource_store_accepted(void) { return m_update.received; }
