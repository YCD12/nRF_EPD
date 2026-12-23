#include "resource_store.h"
#include "resource_protocol.h"
#include "resource_transfer.h"
#include "persistent_record.h"
#include "resource_layout.h"
#include "fm25q04b.h"
#include <assert.h>
#include <setjmp.h>
#include <stdio.h>
#include <string.h>

static uint8_t flash[FM25Q04B_SIZE_BYTES], snapshot[FM25Q04B_SIZE_BYTES];
static int cut = -1;
static size_t prefix;
static jmp_buf power_loss;
static unsigned mutations, reads, depth, executions, sent;
static unsigned watchdog_feeds;
static int read_fail = -1;
static size_t read_fail_prefix;
static bool init_fail, probe_fail, erase_fail, erase_partial;
static bool block_send;
static uint8_t reply[RESOURCE_PACKET_MAX];
static unsigned invalidations, activations, offline_requests;
static uint16_t activated_partitions;
static rs_result_t activation_result;
static bool entry_busy;

static rs_result_t on_resource(void *context, resource_event_t event, uint16_t changed)
{
    assert(context == &reply && depth == 0 && resource_protocol_entered());
    if (event == RESOURCE_ENTER) return entry_busy ? RS_BUSY : RS_OK;
    if (event == RESOURCE_INVALIDATE) invalidations++;
    else if (event == RESOURCE_OFFLINE) offline_requests++;
    else {
        activations++;
        activated_partitions = changed;
        return activation_result;
    }
    return RS_OK;
}

void test_critical_enter(void) { ++depth; }
void test_critical_exit(void) { assert(depth); --depth; }
void app_feed_wdt(void) { ++watchdog_feeds; }
ret_code_t fm25q04b_init(void) { return init_fail ? NRF_ERROR_INTERNAL : NRF_SUCCESS; }
ret_code_t fm25q04b_probe(fm25q04b_jedec_id_t *id)
{ memset(id, 0, sizeof(*id)); return probe_fail ? NRF_ERROR_INTERNAL : NRF_SUCCESS; }
ret_code_t fm25q04b_read(uint32_t at, void *p, size_t n)
{
    assert(depth == 0 && at <= sizeof(flash) && n <= sizeof(flash) - at);
    ++reads;
    if (read_fail == 0) {
        size_t copied = read_fail_prefix < n ? read_fail_prefix : n;
        memcpy(p, flash + at, copied);
        return NRF_ERROR_INTERNAL;
    }
    if (read_fail > 0) --read_fail;
    memcpy(p, flash + at, n);
    return NRF_SUCCESS;
}
static void mutate(uint32_t at, const uint8_t *p, size_t n)
{
    assert(depth == 0 && at <= sizeof(flash) && n <= sizeof(flash) - at);
    ++mutations;
    bool stop = cut == 0;
    if (cut >= 0) --cut;
    if (stop && n > prefix) n = prefix;
    for (size_t i = 0; i < n; ++i) {
        if (p) flash[at + i] &= p[i];
        else flash[at + i] = 0xFF;
    }
    if (stop) longjmp(power_loss, 1);
}
ret_code_t fm25q04b_write(uint32_t at, const void *p, size_t n) { mutate(at, p, n); return NRF_SUCCESS; }
ret_code_t fm25q04b_erase_sector(uint32_t at)
{
    assert(at % 4096 == 0);
    if (erase_fail) return NRF_ERROR_INTERNAL;
    mutate(at, NULL, 4096);
    if (erase_partial) flash[at + 4095] = 0;
    return NRF_SUCCESS;
}
static uint32_t crc(const uint8_t *p, size_t n) { return resource_crc32(UINT32_MAX, p, n) ^ UINT32_MAX; }
static void reboot(void) { resource_protocol_reset(); (void)resource_store_mount(); }
static uint8_t table[48];
static void make_table(void)
{
    memset(table, 0, sizeof(table));
    for (unsigned i = 0; i < 3; ++i) {
        uint8_t *p = table + i * 16;
        p[0] = p[2] = i == 2 ? 8 : i + 1;
        resource_put_u32(p + 4, i * 4096);
        resource_put_u32(p + 8, i == 2 ? sizeof(flash) - 8192 : 4096);
        p[12] = 1;
    }
}
static rs_result_t upload(unsigned id, const uint8_t *p, size_t n)
{
    rs_result_t r = resource_store_begin(id, n, crc(p, n), 1);
    if (r == RS_OK) r = resource_store_write(0, p, n);
    if (r == RS_OK) r = resource_store_commit();
    return r;
}
static void blank(void)
{
    cut = -1;
    memset(flash, 0xFF, sizeof(flash));
    reboot();
    make_table();
    assert(upload(1, table, sizeof(table)) == RS_OK);
}
static void test_boundaries(void)
{
    blank();
    uint8_t data[32], actual[32];
    memset(data, 0x39, sizeof(data));
    unsigned before = mutations;
    assert(resource_store_begin(2, 4096, 0, 1) == RS_INVALID);
    assert(resource_store_begin(8, 12, 0, 1) == RS_WRITE_PROTECTED);
    assert(resource_store_begin(99, 12, 0, 1) == RS_NOT_FOUND);
    assert(before == mutations);
    assert(resource_store_begin(2, sizeof(data), crc(data, sizeof(data)), 1) == RS_OK);
    assert(resource_store_mount() == RS_BUSY);
    assert(resource_store_write(UINT32_MAX, data, 1) == RS_INVALID);
    assert(resource_store_write(1, data, 1) == RS_INVALID);
    assert(resource_store_write(0, data, 16) == RS_OK);
    assert(resource_store_write(0, data, 16) == RS_OK);
    data[0]++;
    assert(resource_store_write(0, data, 16) == RS_INVALID);
    data[0]--;
    assert(resource_store_commit() == RS_INVALID);
    assert(resource_store_write(16, data + 16, 16) == RS_OK);
    assert(resource_store_commit() == RS_OK);
    uint32_t length;
    assert(resource_store_open(2, &length) == RS_OK && length == sizeof(data));
    unsigned reads_before = reads;
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == reads_before + 1U); /* Opened package metadata is cached. */
    assert(!memcmp(actual, data, sizeof(data)));
    assert(resource_store_read(2, UINT32_MAX, actual, 1) == RS_INVALID);
    flash[4096 + 32] ^= 1;
    assert(resource_store_open(2, &length) == RS_CRC && length == 0);
    /* A well-checksummed but overlapping table must never commit. */
    resource_put_u32(table + 16 + 4, 0);
    assert(upload(1, table, sizeof(table)) == RS_INVALID);
    reboot();
    assert(resource_store_mount() != RS_OK);
    make_table();
    assert(upload(1, table, sizeof(table)) == RS_OK); /* damaged table is repairable */
    table[16] = 1;
    assert(upload(1, table, sizeof(table)) == RS_INVALID); /* duplicate ID */
}
static void test_full_table(void)
{
    uint8_t entries[RS_MAX_PARTITIONS * RS_ENTRY_SIZE] = {0};
    blank();
    for (unsigned i = 0; i < RS_MAX_PARTITIONS; ++i) {
        uint8_t *p = entries + i * RS_ENTRY_SIZE;
        p[0] = p[2] = i + 1U;
        p[12] = RS_ABI;
        resource_put_u32(p + 4, i * RS_SECTOR_SIZE);
        resource_put_u32(p + 8, RS_SECTOR_SIZE);
    }
    uint8_t *last = entries + sizeof(entries) - RS_ENTRY_SIZE;
    last[1] = 1U;
    resource_put_u32(last + 4, RS_CAPACITY - RS_SECTOR_SIZE);
    assert(resource_store_begin(1, sizeof(entries), crc(entries, sizeof(entries)), 1) == RS_OK);
    assert(resource_store_buffered_write(0, entries, 19) == RS_OK);
    assert(resource_store_mount() == RS_BUSY);
    assert(resource_store_buffered_write(19, entries + 19, sizeof(entries) - 19) == RS_OK);
    assert(resource_store_commit() == RS_OK);
    unsigned before = reads;
    assert(resource_store_mount() == RS_OK);
    assert(reads - before == 1U + sizeof(entries) / FM25Q04B_PAGE_SIZE + RS_MAX_PARTITIONS);
    rs_partition_t p;
    assert(resource_store_find(256U + RS_MAX_PARTITIONS, &p) == RS_OK);
    assert(p.offset + p.size == RS_CAPACITY && p.schema == RS_ABI && !p.flags);
    /* Check the entire ID, including a duplicate far from its first appearance. */
    last[0] = 2U;
    assert(upload(1, entries, sizeof(entries)) == RS_OK);
    last[1] = 0U;
    assert(upload(1, entries, sizeof(entries)) == RS_INVALID);
    resource_store_abort();
    last[1] = 1U;
    resource_put_u32(last + 4, RS_SECTOR_SIZE);
    assert(upload(1, entries, sizeof(entries)) == RS_INVALID);
    resource_store_abort();
}

static void test_verified_metadata(void)
{
    blank();
    const uint8_t data[] = {1, 2, 3, 4};
    assert(upload(2, data, sizeof(data)) == RS_OK);
    rs_package_info_t info, old_info;
    uint32_t length;
    unsigned start = reads;
    assert(resource_store_info(2, &old_info) == RS_OK);
    assert(resource_store_open(2, &length) == RS_OK);
    unsigned separate_reads = reads - start;
    start = reads;
    assert(resource_store_open_info(2, &info) == RS_OK);
    assert(reads - start < separate_reads);
    assert(info.length == length && info.length == sizeof(data));
    assert(info.revision == old_info.revision && info.crc32 == crc(data, sizeof(data)));
    assert(resource_store_open_info(2, NULL) == RS_INVALID);

    /* Full verification must still read the payload even with a warm cache. */
    flash[4096 + RS_HEADER_SIZE] ^= 1;
    assert(resource_store_info(2, &info) == RS_OK);
    assert(resource_store_open_info(2, &info) == RS_CRC);
    assert(info.length == 0 && info.revision == 0 && info.crc32 == 0);
    flash[4096 + RS_HEADER_SIZE] ^= 1;
    assert(resource_store_open_info(2, &info) == RS_OK);
    read_fail = 0;
    assert(resource_store_open_info(2, &info) == RS_IO);
    assert(info.length == 0 && info.revision == 0 && info.crc32 == 0);
    read_fail = -1;
    /* A failed open must not leave stale metadata available to read(). */
    flash[4096 + 28] = 0;
    uint8_t value;
    assert(resource_store_read(2, 0, &value, 1) == RS_NOT_FOUND);
    assert(upload(2, data, sizeof(data)) == RS_OK);
    assert(resource_store_begin(2, sizeof(data), crc(data, sizeof(data)), 2) == RS_OK);
    memset(&info, 0xff, sizeof(info));
    assert(resource_store_open_info(2, &info) == RS_BUSY);
    assert(info.length == 0 && info.revision == 0 && info.crc32 == 0);
    resource_store_abort();
}
static void test_render_mount_recovery(void)
{
    blank();
    const uint8_t data[] = {0x51, 0x52};
    uint8_t actual[sizeof(data)], status[] = {0x26, 0, 0};
    uint32_t length;
    assert(upload(2, data, sizeof(data)) == RS_OK);
    assert(resource_store_open(2, &length) == RS_OK);
    unsigned before = reads;
    resource_store_render_begin();
    assert(resource_store_render_valid() && reads == before);
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 1U && !memcmp(actual, data, sizeof(data)));

    /* STATUS runs outside maintenance. One failed mount must not leave the
     * otherwise cached consumers permanently unable to find their packages. */
    read_fail = 0;
    assert(resource_protocol_execute(status, sizeof(status), reply) == 16U);
    assert(reply[3] == RS_IO && !resource_protocol_entered());
    before = reads;
    resource_store_render_begin();
    assert(!resource_store_render_valid() && reads == before + 1U);
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_NOT_FOUND);
    assert(reads == before + 1U); /* No repeated mount per payload/glyph read. */
    read_fail = -1;
    before = reads;
    resource_store_render_begin();
    assert(resource_store_render_valid() && reads > before);
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
    assert(!memcmp(actual, data, sizeof(data)));
    before = reads;
    resource_store_render_begin();
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
    assert(resource_store_render_valid() && reads == before + 1U);

    /* A mounted table does not permit rendering during a package write. */
    assert(resource_store_begin(2, sizeof(data), crc(data, sizeof(data)), 2) == RS_OK);
    before = reads;
    resource_store_render_begin();
    assert(!resource_store_render_valid() && reads == before);
    resource_store_abort();
    assert(upload(2, data, sizeof(data)) == RS_OK);

    /* Table replacement clears the view; neither an active nor an aborted
     * incomplete replacement may silently reuse the old partition addresses. */
    assert(resource_store_begin(1, sizeof(table), crc(table, sizeof(table)), 2) == RS_OK);
    before = reads;
    resource_store_render_begin();
    assert(!resource_store_render_valid() && reads == before);
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_NOT_FOUND);
    resource_store_abort();
    resource_store_render_begin();
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_NOT_FOUND);
    assert(!resource_store_render_valid());
    assert(upload(1, table, sizeof(table)) == RS_OK);
    resource_store_render_begin();
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
    assert(resource_store_render_valid() && !memcmp(actual, data, sizeof(data)));
    puts("render mount: STATUS IO recovery, bounded retries, maintenance exclusion and table invalidation OK");
}
static void test_power_loss(unsigned id, bool buffered)
{
    uint8_t old[40], next[40], actual[40];
    memset(old, 0x11, sizeof(old));
    memset(next, 0x22, sizeof(next));
    blank();
    assert(upload(2, old, sizeof(old)) == RS_OK);
    memcpy(snapshot, flash, sizeof(flash));
    unsigned interruptions = 0;
    for (volatile unsigned step = 0; step < 9; ++step) {
        for (volatile unsigned bytes = 0; bytes <= 49; ++bytes) {
            memcpy(flash, snapshot, sizeof(flash));
            reboot();
            prefix = bytes == 49 ? 4096 : bytes;
            cut = step;
            if (setjmp(power_loss) == 0) {
                const uint8_t *data = id == 1 ? table : next;
                size_t n = id == 1 ? sizeof(table) : sizeof(next);
                if (!buffered) (void)upload(id, data, n);
                else if (resource_store_begin(id, n, crc(data, n), 2) == RS_OK) {
                    assert(resource_store_buffered_write(0, data, 13) == RS_OK);
                    assert(resource_store_received() == 0 && resource_store_accepted() == 13);
                    assert(resource_store_commit() == RS_INVALID);
                    assert(resource_store_buffered_write(13, data + 13, n - 13) == RS_OK);
                    (void)resource_store_commit();
                }
            } else ++interruptions;
            cut = -1;
            reboot();
            uint32_t length;
            rs_result_t r = resource_store_open(id, &length);
            if (r == RS_OK && id == 2) {
                assert(length == sizeof(old));
                assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
                assert(!memcmp(actual, old, sizeof(old)) || !memcmp(actual, next, sizeof(next)));
            }
            if (id == 1 && r == RS_OK) assert(length == sizeof(table));
        }
    }
    assert(interruptions);
}
static void test_sector_crossing(void)
{
    blank();
    resource_put_u32(table + 16 + 8, 8192);
    resource_put_u32(table + 32 + 4, 12288);
    resource_put_u32(table + 32 + 8, sizeof(flash) - 12288);
    assert(upload(1, table, sizeof(table)) == RS_OK);
    uint8_t data[5000], actual[31];
    memset(data, 0x53, sizeof(data));
    flash[12288] = 0x76; /* adjacent partition must remain untouched */
    assert(resource_store_begin(2, sizeof(data), crc(data, sizeof(data)), 7) == RS_OK);
    assert(resource_store_write(0, data, 4050) == RS_OK);
    assert(resource_store_write(4050, data + 4050, 950) == RS_OK);
    assert(resource_store_commit() == RS_OK && flash[12288] == 0x76);
    uint32_t length;
    assert(resource_store_open(2, &length) == RS_OK && length == sizeof(data));
    assert(resource_store_read(2, 4050, actual, sizeof(actual)) == RS_OK);
    assert(!memcmp(actual, data, sizeof(actual)));
    /* A changed table cannot redirect an erase after the original mount. */
    flash[32 + 16 + 4] ^= 1;
    unsigned before = mutations;
    assert(resource_store_begin(2, 1, 0, 1) == RS_CRC);
    assert(before == mutations);
}
static void test_persistent_record(void)
{
    const uint32_t magic = 0x31545354UL; /* TST1 */
    uint8_t data[] = {1, 2, 3, 4, 5}, actual[8] = {0};
    persistent_record_info_t info;
    blank();
    assert(persistent_record_save(2, magic, data, sizeof(data), false, &info) == RS_OK);
    assert(info.revision == 1 && info.length == sizeof(data));
    assert(info.data_crc == crc(data, sizeof(data)));
    assert(persistent_record_load(2, magic, actual, sizeof(actual), &info) == RS_OK);
    assert(info.revision == 1 && info.length == sizeof(data));
    assert(!memcmp(actual, data, sizeof(data)));
    data[0] = 9;
    const uint8_t tail[RS_CONFIG_TAIL_SIZE] = {1, 2, 3, 4};
    assert(persistent_record_save_config(magic, data, sizeof(data), tail, &info) == RS_OK);
    assert(info.revision == 2);
    assert(persistent_record_load(2, magic, actual, sizeof(data), &info) == RS_OK);
    assert(info.length == sizeof(data) && !memcmp(actual, data, sizeof(data)));
    assert(!memcmp(flash + RS_OFFSET_EPD_CONFIG + RS_SECTOR_SIZE - sizeof(tail), tail, sizeof(tail)));
    uint8_t tail_read[RS_CONFIG_TAIL_SIZE];
    assert(resource_store_read_config_tail(tail_read) == RS_OK);
    assert(!memcmp(tail_read, tail, sizeof(tail)));
    assert(persistent_record_save(2, magic, NULL, 0, true, &info) == RS_OK);
    assert(info.revision == 3 && info.data_crc == 0);
    assert(persistent_record_load(2, magic, actual, sizeof(actual), &info) == RS_NOT_FOUND);
}
static uint32_t send_reply(void *context, uint32_t generation, uint8_t *p, uint16_t n)
{
    (void)context;
    assert(generation && depth == 0 && n <= RESOURCE_PACKET_MAX);
    ++executions;
    if (block_send) return NRF_ERROR_RESOURCES;
    memcpy(reply, p, n);
    ++sent;
    return NRF_SUCCESS;
}
static void process(unsigned gen, bool connected, unsigned now)
{
    resource_transfer_process(NULL, gen, connected, true, now, resource_protocol_execute, send_reply);
}
static void test_protocol(void)
{
    blank();
    uint8_t request[] = {0x26, 6, 1, 'M', 'I', 'G', '1'};
    resource_transfer_receive(request, sizeof(request), 1);
    block_send = true;
    process(1, true, 1);
    assert(executions == 1 && !sent);
    block_send = false;
    process(1, true, 2);
    assert(sent == 1 && reply[3] == RS_OK);
    unsigned before = mutations;
    resource_transfer_receive(request, sizeof(request), 1);
    process(1, true, 3);
    assert(sent == 2 && before == mutations);
    uint8_t begin[16] = {0x26, 2, 2, 2};
    resource_put_u32(begin + 4, 32);
    resource_transfer_receive(begin, sizeof(begin), 1);
    process(1, true, 4);
    assert(reply[3] == RS_OK);
    before = mutations;
    resource_transfer_receive(begin, sizeof(begin), 1);
    process(1, true, 5);
    assert(mutations == before); /* duplicate BEGIN must not erase again */
    uint8_t leave[] = {0x26, 7, 3};
    resource_transfer_receive(leave, sizeof(leave), 1);
    process(1, true, 6);
    assert(reply[3] == RS_OK && !resource_store_active() && !resource_protocol_entered());
    process(2, false, 6);
    assert(!resource_store_active());
    resource_transfer_receive(begin, sizeof(begin), 3);
    process(3, true, 7);
    assert(reply[3] == RS_WRITE_PROTECTED); /* ENTER is connection owned */
    uint8_t read_bad[] = {0x26, 1, 3, 0xff, 0xff, 0xff, 0xff, 16};
    resource_transfer_receive(read_bad, sizeof(read_bad), 3);
    process(3, true, 8);
    assert(reply[3] == RS_INVALID);
}
static void test_activation(void)
{
    blank();
    resource_protocol_set_handler(on_resource, &reply);
    process(4, true, 100);
    uint8_t enter[] = {0x26, 6, 10, 'M', 'I', 'G', '1'};
    uint8_t begin[16] = {0x26, 2, 11, 2};
    uint8_t write[] = {0x26, 3, 12, 0, 0, 0, 0, 42};
    uint8_t commit[] = {0x26, 4, 13}, leave[] = {0x26, 7, 14}, run[] = {0x26, 8, 15};
    resource_put_u32(begin + 4, 1);
    resource_put_u32(begin + 8, crc(write + 7, 1));
    resource_put_u32(begin + 12, 2);

    entry_busy = true;
    resource_transfer_receive(enter, sizeof(enter), 4); process(4, true, 99);
    assert(reply[3] == RS_BUSY && !resource_protocol_entered());
    entry_busy = false; enter[2]++;

    resource_transfer_receive(enter, sizeof(enter), 4); process(4, true, 100);
    process(4, true, 159); assert(resource_protocol_entered());
    process(4, true, 160); assert(!resource_protocol_entered() && !activations);
    /* Timeout covers ENTER with no BEGIN and idle time after COMMIT. */
    resource_transfer_receive(enter, sizeof(enter), 4); process(4, true, 161);
    resource_transfer_receive(begin, sizeof(begin), 4); process(4, true, 162);
    assert(invalidations == 1);
    resource_transfer_receive(begin, sizeof(begin), 4); process(4, true, 163);
    assert(invalidations == 1);
    resource_transfer_receive(write, sizeof(write), 4); process(4, true, 164);
    resource_transfer_receive(commit, sizeof(commit), 4); process(4, true, 165);
    assert(reply[3] == RS_OK && !resource_store_active());
    process(4, true, 225);
    assert(!resource_protocol_entered() && activations == 1 && activated_partitions == (1U << 2));

    /* A semantic error must prevent offline mode, including retry after LEAVE. */
    resource_transfer_receive(enter, sizeof(enter), 4); process(4, true, 226);
    resource_transfer_receive(begin, sizeof(begin), 4); process(4, true, 227);
    activation_result = RS_INVALID;
    resource_transfer_receive(leave, sizeof(leave), 4); process(4, true, 228);
    assert(reply[3] == RS_INVALID && !resource_protocol_entered());
    leave[2]++;
    resource_transfer_receive(leave, sizeof(leave), 4); process(4, true, 228);
    assert(reply[3] == RS_INVALID && !resource_protocol_entered());
    resource_transfer_receive(run, sizeof(run), 4); process(4, true, 229);
    assert(reply[3] == RS_INVALID && offline_requests == 0 && activated_partitions == (1U << 2));
    activation_result = RS_OK;
    run[2]++;
    resource_transfer_receive(run, sizeof(run), 4); process(4, true, 230);
    assert(reply[3] == RS_OK && offline_requests == 1);
    unsigned before = activations;
    resource_transfer_receive(run, sizeof(run), 4); process(4, true, 231);
    assert(activations == before && offline_requests == 1);

    resource_transfer_receive(enter, sizeof(enter), 4); process(4, true, 232);
    resource_transfer_receive(begin, sizeof(begin), 4); process(4, true, 233);
    process(5, false, 234);
    assert(activations == before + 1 && !resource_store_active() && !resource_protocol_entered());
    process(5, false, 235);
    assert(activations == before + 1); /* Disconnected main loop does not keep reloading. */
    resource_protocol_set_handler(NULL, NULL);
}

static void test_disconnected_read_cache(void)
{
    blank();
    uint8_t data[] = {7, 8}, actual[2];
    assert(upload(2, data, sizeof(data)) == RS_OK);
    process(6, false, 240);
    uint32_t length;
    assert(resource_store_open(2, &length) == RS_OK);
    for (unsigned i = 0; i < 5; ++i) process(6, false, 241 + i);
    unsigned before = reads;
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
    assert(!memcmp(data, actual, sizeof(data)) && reads == before + 1);
}

static void test_cache_replacement(void)
{
    blank();
    uint8_t full_table[8 * RS_ENTRY_SIZE] = {0};
    for (unsigned i = 0; i < 8; ++i) {
        uint8_t *p = full_table + i * RS_ENTRY_SIZE;
        p[0] = p[2] = i + 1;
        p[12] = RS_ABI;
        resource_put_u32(p + 4, i * 4096);
        resource_put_u32(p + 8, 4096);
    }
    assert(upload(1, full_table, sizeof(full_table)) == RS_OK);
    uint8_t calendar[] = {0x51, 0x52}, ui[] = {0x61, 0x62}, actual[2];
    assert(upload(5, calendar, sizeof(calendar)) == RS_OK);
    assert(upload(6, ui, sizeof(ui)) == RS_OK);
    uint32_t length;
    assert(resource_store_open(5, &length) == RS_OK);
    assert(resource_store_open(6, &length) == RS_OK);
    unsigned before = reads;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 7 && !memcmp(calendar, actual, sizeof(actual)));
    before = reads;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 1); /* The miss replaced the existing metadata slot. */

    assert(resource_store_open(6, &length) == RS_OK);
    assert(resource_store_read(5, UINT32_MAX, actual, 1) == RS_INVALID);
    before = reads;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 7); /* An invalid range must not install a cache. */
    flash[4 * 4096 + RS_HEADER_SIZE] ^= 1;
    assert(resource_store_open(5, &length) == RS_CRC && length == 0);
    flash[4 * 4096] ^= 1;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_NOT_FOUND);
    flash[4 * 4096] ^= 1;
    flash[4 * 4096 + RS_HEADER_SIZE] ^= 1;
    assert(resource_store_open(5, &length) == RS_OK);

    assert(resource_store_mount() == RS_OK);
    before = reads;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 7);
    resource_store_abort();
    before = reads;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 7);
    assert(resource_store_begin(6, sizeof(ui), crc(ui, sizeof(ui)), 2) == RS_OK);
    before = reads;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 7);
    assert(resource_store_write(0, ui, sizeof(ui)) == RS_OK);
    assert(resource_store_commit() == RS_OK);
    before = reads;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(reads == before + 7);

    /* Table BEGIN has a separate repair path. It must not retain a cached
     * address, even if the first invalidation write/readback fails. */
    read_fail = 0;
    assert(resource_store_begin(1, sizeof(full_table), crc(full_table, sizeof(full_table)), 2) == RS_IO);
    read_fail = -1;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_NOT_FOUND);
    resource_store_abort();
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_NOT_FOUND);
    assert(upload(1, full_table, sizeof(full_table)) == RS_OK);
    assert(resource_store_open(5, &length) == RS_OK);
    memcpy(flash + 9 * 4096, flash + 4 * 4096, 4096);
    resource_put_u32(full_table + 4 * RS_ENTRY_SIZE + 4, 9 * 4096);
    assert(resource_store_begin(1, sizeof(full_table), crc(full_table, sizeof(full_table)), 3) == RS_OK);
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_NOT_FOUND);
    assert(resource_store_write(0, full_table, sizeof(full_table)) == RS_OK);
    assert(resource_store_commit() == RS_OK);
    flash[4 * 4096 + RS_HEADER_SIZE] = 0xFF;
    assert(resource_store_read(5, 0, actual, sizeof(actual)) == RS_OK);
    assert(!memcmp(calendar, actual, sizeof(actual)));
}

static void test_flash_crc(void)
{
    uint8_t data[513];
    for (unsigned i = 0; i < sizeof(data); ++i) data[i] = (uint8_t)i;
    memcpy(flash + 123, data, sizeof(data));
    unsigned before = reads, fed_before = watchdog_feeds;
    assert(resource_crc32_flash(123, sizeof(data), crc(data, sizeof(data))) == RS_OK);
    assert(reads == before + 3 && watchdog_feeds == fed_before + 3);
    assert(resource_crc32_flash(123, sizeof(data), 0) == RS_CRC);
    before = reads; fed_before = watchdog_feeds;
    read_fail = 1;
    assert(resource_crc32_flash(123, sizeof(data), crc(data, sizeof(data))) == RS_IO);
    read_fail = -1;
    assert(reads == before + 2 && watchdog_feeds == fed_before + 1);
    before = reads;
    assert(resource_crc32_flash(sizeof(flash), 1, 0) == RS_INVALID);
    assert(resource_crc32_flash(UINT32_MAX, 2, 0) == RS_INVALID);
    assert(resource_crc32_flash(sizeof(flash), 0, 0) == RS_OK);
    assert(reads == before);
}

static void test_buffered_pages(void)
{
    blank();
    resource_put_u32(table + 16 + 8, 8192);
    resource_put_u32(table + 32 + 4, 12288);
    resource_put_u32(table + 32 + 8, sizeof(flash) - 12288);
    assert(upload(1, table, sizeof(table)) == RS_OK);
    uint8_t data[5000], actual[5000];
    for (unsigned i = 0; i < sizeof(data); ++i) data[i] = (uint8_t)(i * 17U);
    flash[12288] = 0x73;
    assert(resource_store_begin(2, sizeof(data), crc(data, sizeof(data)), 3) == RS_OK);
    unsigned before = mutations;
    for (unsigned at = 0; at < sizeof(data);) {
        unsigned n = sizeof(data) - at;
        if (n > 237) n = 237;
        assert(resource_store_buffered_write(at, data + at, n) == RS_OK);
        unsigned changed = mutations;
        /* A lost ACK can retry bytes spanning both Flash and the partial page. */
        assert(resource_store_buffered_write(at, data + at, n) == RS_OK);
        assert(mutations == changed);
        data[at] ^= 1;
        assert(resource_store_buffered_write(at, data + at, n) == RS_INVALID);
        data[at] ^= 1;
        assert(resource_store_write(at, data + at, n) == RS_INVALID);
        at += n;
        assert(resource_store_accepted() == at);
        unsigned durable = at == sizeof(data) ? at : ((at + 32) / 256) * 256 - 32;
        assert(resource_store_received() == durable);
    }
    assert(mutations == before + 20 + 1); /* 20 pages and one subsequent sector erase. */
    assert(resource_store_commit() == RS_OK && flash[12288] == 0x73);
    uint32_t length;
    assert(resource_store_open(2, &length) == RS_OK && length == sizeof(data));
    assert(resource_store_read(2, 0, actual, sizeof(actual)) == RS_OK);
    assert(!memcmp(actual, data, sizeof(data)));
    /* Disconnect loses only the accepted RAM tail, never exposes an incomplete package. */
    assert(resource_store_begin(2, sizeof(data), crc(data, sizeof(data)), 4) == RS_OK);
    assert(resource_store_buffered_write(0, data, 13) == RS_OK);
    reboot();
    assert(resource_store_open(2, &length) != RS_OK);
    assert(!resource_store_active() && !resource_store_accepted());
}

static void test_large_protocol(void)
{
    blank();
    resource_protocol_set_handler(NULL, NULL);
    uint8_t q[RESOURCE_PACKET_MAX] = {0x26, 1, 20, 0, 0, 0, 0, 240};
    resource_protocol_set_data_limit(20);
    assert(resource_protocol_execute(q, 8, reply) == 4 && reply[3] == RS_INVALID);
    resource_protocol_set_data_limit(244);
    assert(resource_protocol_execute(q, 8, reply) == 244 && reply[3] == RS_OK);
    q[7] = 241;
    assert(resource_protocol_execute(q, 8, reply) == 4 && reply[3] == RS_INVALID);
    q[1] = 0;
    assert(resource_protocol_execute(q, 3, reply) == 16 && (reply[4] & 0x38) == 0x38);
    uint8_t enter[] = {0x26, 6, 21, 'M', 'I', 'G', '1'};
    resource_protocol_execute(enter, sizeof(enter), reply);
    q[1] = 2; q[3] = 2;
    uint8_t data[237]; memset(data, 0x38, sizeof(data));
    resource_put_u32(q + 4, sizeof(data)); resource_put_u32(q + 8, crc(data, sizeof(data)));
    resource_put_u32(q + 12, 7);
    resource_protocol_execute(q, 16, reply); assert(reply[3] == RS_OK);
    q[1] = 10; resource_put_u32(q + 3, 0); memcpy(q + 7, data, sizeof(data));
    resource_protocol_set_data_limit(20);
    resource_protocol_execute(q, sizeof(q), reply); assert(reply[3] == RS_INVALID);
    resource_protocol_set_data_limit(244);
    assert(resource_protocol_execute(q, sizeof(q), reply) == 12 && reply[3] == RS_OK);
    assert(resource_get_u32(reply + 4) == 237 && resource_get_u32(reply + 8) == 237);
    q[1] = 9; q[3] = 2;
    resource_protocol_execute(q, 4, reply); assert(reply[3] == RS_BUSY);
    q[1] = 4; resource_protocol_execute(q, 3, reply); assert(reply[3] == RS_OK);
    q[1] = 9;
    assert(resource_protocol_execute(q, 4, reply) == 16 && reply[3] == RS_OK);
    assert(resource_get_u32(reply + 4) == 7 && resource_get_u32(reply + 8) == 237);
    assert(resource_get_u32(reply + 12) == crc(data, sizeof(data)));
    flash[4096 + 32 + 17] ^= 1;
    assert(resource_protocol_execute(q, 4, reply) == 4 && reply[3] == RS_CRC);
    resource_protocol_reset(); resource_protocol_set_data_limit(20);
}

static void expect_protocol_reply(const uint8_t *q, uint8_t n, rs_result_t status,
                                  const uint8_t *body, uint8_t body_length, uint8_t dirty)
{
    uint8_t expected[RESOURCE_PACKET_MAX] = {0xA7, n > 1U ? q[1] : 0xFF,
                                           n > 2U ? q[2] : 0, (uint8_t)status};
    if (body_length) memcpy(expected + 4, body, body_length);
    memset(reply, dirty, sizeof(reply));
    uint8_t length = resource_protocol_execute(q, n, reply);
    assert(length == 4U + body_length && !memcmp(reply, expected, length));
}

/* All transmitted bytes must be defined independently of the reply buffer's
 * old contents. A partial failing raw read must not increase the reply length. */
static void test_protocol_defined_replies(void)
{
    for (unsigned pass = 0U; pass < 2U; pass++) {
        uint8_t dirty = pass ? 0x5A : 0xA5;
        uint8_t q[RESOURCE_PACKET_MAX] = {0x26, 0xFF, 0x83};
        uint8_t body[240] = {0};
        resource_protocol_set_handler(NULL, NULL);
        blank();
        resource_protocol_set_data_limit(RESOURCE_PACKET_MAX);
        for (uint8_t n = 0U; n < 3U; n++)
            expect_protocol_reply(q, n, RS_INVALID, NULL, 0U, dirty);
        expect_protocol_reply(q, 3U, RS_INVALID, NULL, 0U, dirty);
        q[0] = 0x25;
        expect_protocol_reply(q, 3U, RS_INVALID, NULL, 0U, dirty);
        q[0] = 0x26; q[1] = 0U;
        body[0] = RESOURCE_CAP_WRITE | RESOURCE_CAP_LARGE_PACKETS |
                  RESOURCE_CAP_VERIFY | RESOURCE_CAP_BUFFERED_WRITE | RESOURCE_CAP_ERASE | RESOURCE_CAP_TODO_COUNTS;
        body[1] = RS_ABI;
        resource_put_u32(body + 8, FM25Q04B_SIZE_BYTES);
        expect_protocol_reply(q, 3U, RS_OK, body, 12U, dirty);
        expect_protocol_reply(q, 4U, RS_INVALID, NULL, 0U, dirty);
        q[1] = 1U; q[7] = 240U;
        expect_protocol_reply(q, 8U, RS_OK, flash, 240U, dirty);
        expect_protocol_reply(q, 7U, RS_INVALID, NULL, 0U, dirty);
        q[7] = 0U;
        expect_protocol_reply(q, 8U, RS_INVALID, NULL, 0U, dirty);
        q[7] = 241U;
        expect_protocol_reply(q, 8U, RS_INVALID, NULL, 0U, dirty);
        q[7] = 16U; resource_put_u32(q + 3, UINT32_MAX);
        expect_protocol_reply(q, 8U, RS_INVALID, NULL, 0U, dirty);
        resource_put_u32(q + 3, FM25Q04B_SIZE_BYTES);
        expect_protocol_reply(q, 8U, RS_INVALID, NULL, 0U, dirty);
        resource_put_u32(q + 3, FM25Q04B_SIZE_BYTES - 15U);
        expect_protocol_reply(q, 8U, RS_INVALID, NULL, 0U, dirty);
        resource_put_u32(q + 3, FM25Q04B_SIZE_BYTES - 16U);
        expect_protocol_reply(q, 8U, RS_OK, flash + FM25Q04B_SIZE_BYTES - 16U, 16U, dirty);
        resource_put_u32(q + 3, 0U);
        read_fail = 0; read_fail_prefix = 3U;
        expect_protocol_reply(q, 8U, RS_IO, NULL, 0U, dirty);
        assert(!memcmp(reply + 4, flash, read_fail_prefix));
        read_fail = -1; read_fail_prefix = 0U;
        resource_protocol_reset(); init_fail = true;
        expect_protocol_reply(q, 8U, RS_IO, NULL, 0U, dirty);
        init_fail = false; probe_fail = true;
        expect_protocol_reply(q, 8U, RS_IO, NULL, 0U, dirty);
        probe_fail = false;

        for (unsigned op = 2U; op <= 10U; op++) {
            if (op != 2U && op != 3U && op != 4U && op != 10U) continue;
            q[1] = (uint8_t)op;
            expect_protocol_reply(q, 3U, RS_WRITE_PROTECTED, NULL, 0U, dirty);
        }
        q[1] = 9U; q[3] = 99U;
        expect_protocol_reply(q, 4U, RS_NOT_FOUND, NULL, 0U, dirty);
        q[1] = 6U; memcpy(q + 3, "BAD1", 4U);
        expect_protocol_reply(q, 7U, RS_INVALID, NULL, 0U, dirty);
        memcpy(q + 3, "MIG1", 4U);
        expect_protocol_reply(q, 6U, RS_INVALID, NULL, 0U, dirty);
        for (unsigned i = 3; i < 7; ++i) {
            q[i] ^= 1U;
            expect_protocol_reply(q, 7U, RS_INVALID, NULL, 0U, dirty);
            assert(!resource_protocol_entered());
            q[i] ^= 1U;
        }
        expect_protocol_reply(q, 7U, RS_OK, NULL, 0U, dirty);
        uint8_t data[] = {42U, 43U, 44U, 45U, 46U};
        q[1] = 2U; q[3] = 2U;
        resource_put_u32(q + 4, sizeof(data));
        resource_put_u32(q + 8, crc(data, sizeof(data)));
        resource_put_u32(q + 12, 17U);
        expect_protocol_reply(q, 15U, RS_INVALID, NULL, 0U, dirty);
        expect_protocol_reply(q, 16U, RS_OK, NULL, 0U, dirty);
        expect_protocol_reply(q, 16U, RS_BUSY, NULL, 0U, dirty);
        q[1] = 9U;
        expect_protocol_reply(q, 4U, RS_BUSY, NULL, 0U, dirty);
        q[1] = 3U; resource_put_u32(q + 3, 0U); memcpy(q + 7, data, sizeof(data));
        expect_protocol_reply(q, 12U, RS_OK, NULL, 0U, dirty);
        q[1] = 10U;
        resource_put_u32(body, sizeof(data)); resource_put_u32(body + 4, sizeof(data));
        expect_protocol_reply(q, 12U, RS_INVALID, body, 8U, dirty);
        q[1] = 4U; read_fail = 0;
        expect_protocol_reply(q, 3U, RS_IO, NULL, 0U, dirty);
        read_fail = -1;
        expect_protocol_reply(q, 3U, RS_OK, NULL, 0U, dirty);
        q[1] = 9U; q[3] = 2U;
        resource_put_u32(body, 17U); resource_put_u32(body + 4, sizeof(data));
        resource_put_u32(body + 8, crc(data, sizeof(data)));
        expect_protocol_reply(q, 4U, RS_OK, body, 12U, dirty);
        read_fail = 0;
        expect_protocol_reply(q, 4U, RS_IO, NULL, 0U, dirty);
        read_fail = -1;

        q[1] = 2U; q[3] = 2U;
        resource_put_u32(q + 4, sizeof(data));
        resource_put_u32(q + 8, crc(data, sizeof(data)));
        resource_put_u32(q + 12, 18U);
        expect_protocol_reply(q, 16U, RS_OK, NULL, 0U, dirty);
        q[1] = 10U; resource_put_u32(q + 3, 0U); memcpy(q + 7, data, 2U);
        resource_put_u32(body, 2U); resource_put_u32(body + 4, 0U);
        expect_protocol_reply(q, 9U, RS_OK, body, 8U, dirty);
        resource_put_u32(q + 3, 4U);
        expect_protocol_reply(q, 9U, RS_INVALID, body, 8U, dirty);
        resource_put_u32(q + 3, 2U); memcpy(q + 7, data + 2, 3U);
        resource_put_u32(body, sizeof(data)); resource_put_u32(body + 4, sizeof(data));
        expect_protocol_reply(q, 10U, RS_OK, body, 8U, dirty);
        q[1] = 4U;
        expect_protocol_reply(q, 3U, RS_OK, NULL, 0U, dirty);
        q[1] = 9U; q[3] = 2U; flash[4096U + RS_HEADER_SIZE] ^= 1U;
        expect_protocol_reply(q, 4U, RS_CRC, NULL, 0U, dirty);
        q[1] = 5U;
        expect_protocol_reply(q, 3U, RS_OK, NULL, 0U, dirty);
        q[1] = 7U;
        expect_protocol_reply(q, 3U, RS_OK, NULL, 0U, dirty);
        q[1] = 8U;
        expect_protocol_reply(q, 3U, RS_INVALID, NULL, 0U, dirty);
        resource_protocol_set_handler(on_resource, &reply); entry_busy = true;
        expect_protocol_reply(q, 3U, RS_BUSY, NULL, 0U, dirty);
        entry_busy = false; activation_result = RS_INVALID;
        expect_protocol_reply(q, 3U, RS_INVALID, NULL, 0U, dirty);
        activation_result = RS_OK;
        expect_protocol_reply(q, 3U, RS_OK, NULL, 0U, dirty);
        assert(!resource_protocol_entered());
        resource_protocol_set_handler(NULL, NULL);
        resource_protocol_reset();
    }
    resource_protocol_set_data_limit(20U);
    puts("protocol replies: exact transmitted bytes with dirty buffers, IO errors and partial raw reads OK");
}

int main(void)
{
    uint8_t wire[6] = {0x55, 0, 0, 0, 0, 0xaa};
    resource_put_u32(wire + 1, 0xFEDCBA98U);
    assert(memcmp(wire, (uint8_t[]){0x55, 0x98, 0xba, 0xdc, 0xfe, 0xaa}, sizeof(wire)) == 0);
    assert(resource_get_u32(wire + 1) == 0xFEDCBA98U);
    assert(crc((const uint8_t *)"123456789", 9) == 0xCBF43926UL);
    test_boundaries();
    test_full_table();
    test_verified_metadata();
    test_render_mount_recovery();
    test_power_loss(1, false);
    test_power_loss(2, false);
    test_power_loss(1, true);
    test_power_loss(2, true);
    test_sector_crossing();
    test_persistent_record();
    test_protocol();
    test_activation();
    test_disconnected_read_cache();
    test_cache_replacement();
    test_flash_crc();
    test_buffered_pages();
    test_large_protocol();
    test_protocol_defined_replies();
    puts("resource store: boundaries, CRC, power loss, repair, retries, cache refill/invalidation and relocation OK");
    return 0;
}
