#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "epd_resources.h"
#include "font_store.h"
#include "fm25q04b.h"
#include "calendar_resources.h"
#include "ui_resources.h"
#include "todo_items.h"
#include "resource_layout.h"

static uint8_t flash[FM25Q04B_SIZE_BYTES], fonts[262144];
static bool flash_initialized;
static unsigned font_reads, table_headers, table_reads;
static bool fail_once;
static uint32_t fail_start, fail_end;
void app_feed_wdt(void) {}
ret_code_t fm25q04b_init(void) { flash_initialized = true; return NRF_SUCCESS; }
ret_code_t fm25q04b_probe(fm25q04b_jedec_id_t *id) { memset(id, 0, sizeof(*id)); return NRF_SUCCESS; }
ret_code_t fm25q04b_read(uint32_t at, void *p, size_t n)
{
    if (!flash_initialized) return NRF_ERROR_INVALID_STATE;
    if (at == RS_OFFSET_PARTITION_TABLE) ++table_headers;
    if (at < RS_SECTOR_SIZE) ++table_reads;
    assert(at <= sizeof(flash) && n <= sizeof(flash) - at);
    if (fail_once && at >= fail_start && at < fail_end) {
        fail_once = false;
        return NRF_ERROR_INTERNAL;
    }
    if (at >= 0x18000 && at < 0x58000) ++font_reads;
    memcpy(p, flash + at, n); return NRF_SUCCESS;
}
ret_code_t fm25q04b_write(uint32_t at, const void *p, size_t n)
{
    assert(at <= sizeof(flash) && n <= sizeof(flash) - at);
    for (size_t i = 0; i < n; ++i) flash[at + i] &= ((const uint8_t *)p)[i];
    return NRF_SUCCESS;
}
ret_code_t fm25q04b_erase_sector(uint32_t at)
{
    assert(at % 4096 == 0 && at < sizeof(flash));
    memset(flash + at, 255, 4096); return NRF_SUCCESS;
}
int fm25q04b_read_region(const void *ctx, uint32_t at, uint8_t *p, size_t n)
{
    const fm25q04b_region_t *r = ctx;
    assert(at <= r->length && n <= r->length - at);
    return fm25q04b_read(r->base_address + at, p, n);
}
static void replace(unsigned id, const uint8_t *p, uint32_t n)
{
    epd_resources_invalidate_partitions(1U << id);
    assert(!epd_resources_ready());
    assert((font_store_get_source(0) != NULL) == (id != 7));
    assert(resource_store_begin(id, n, resource_crc32(UINT32_MAX, p, n) ^ UINT32_MAX, 2) == RS_OK);
    assert(resource_store_write(0, p, n) == RS_OK);
    assert(resource_store_commit() == RS_OK);
}
int main(int argc, char **argv)
{
    assert(argc == 2);
    FILE *f = fopen(argv[1], "rb"); assert(f);
    assert(fread(flash, 1, sizeof(flash), f) == sizeof(flash)); fclose(f);
    /* The boot mount used to run before ble_epd_init() initialized SPI. */
    assert(epd_resources_reload() == RS_IO && !epd_resources_ready());
    assert(fm25q04b_init() == NRF_SUCCESS);
    assert(epd_resources_load_pending() && !todo_items_ready());
    /* A startup table read can also fail after the SPI driver is ready. */
    fail_start = RS_OFFSET_PARTITION_TABLE; fail_end = fail_start + 1U; fail_once = true;
    assert(epd_resources_reload() == RS_IO && !todo_items_ready() && !fail_once);
    fail_once = true;
    assert(!todo_items_init() && todo_items_load_pending() && !todo_items_ready());
    epd_resources_invalidate_partitions(1U << RS_PART_UI_RESOURCES);
    assert(epd_resources_load_pending());
    fail_once = true;
    assert(epd_resources_apply() == RS_IO && epd_resources_load_pending());
    table_headers = table_reads = 0;
    assert(epd_resources_prepare_display(true) && epd_resources_ready() && !epd_resources_load_pending());
    printf("Activation: %u table headers, %u table reads\n", table_headers, table_reads);
    assert(table_headers == 1U); /* One fresh mount shared by all package validators. */
    assert(todo_items_ready() && todo_items_count() == 1U);

    todo_items_suspend_display(); /* Simulate a new boot. */
    fail_start = RS_OFFSET_TODO_ITEMS; fail_end = fail_start + 1U; fail_once = true;
    assert(epd_resources_reload() == RS_OK && epd_resources_ready() && !fail_once);
    assert(todo_items_load_pending() && epd_resources_prepare_display(false) && todo_items_load_pending());
    /* STATUS can discard the table while the optional TODO read is pending. */
    fail_start = RS_OFFSET_PARTITION_TABLE; fail_end = fail_start + 1U; fail_once = true;
    assert(resource_store_mount() == RS_IO && epd_resources_ready());
    fail_once = true;
    assert(!epd_resources_prepare_display(true) && todo_items_load_pending() && !todo_items_ready());
    assert(epd_resources_prepare_display(true) && todo_items_ready() && todo_items_count() == 1U);

    const uint8_t large_font_height = 56U;
    fail_start = RS_OFFSET_UI_RESOURCES; fail_end = fail_start + RS_SIZE_UI_RESOURCES; fail_once = true;
    assert(ui_resources_todo_capacity(large_font_height) == 6U && fail_once);
    fail_once = false;
    uint8_t ui[4096];uint32_t ui_length;
    assert(resource_store_open(6,&ui_length)==RS_OK&&ui_length<=sizeof(ui));
    assert(resource_store_read(6, 0, ui, ui_length) == RS_OK);
    ui[16 + 8] = 12; /* Move calendar header from x=10 to x=12. */
    replace(6, ui, ui_length);
    unsigned before = font_reads;
    assert(epd_resources_apply() == RS_OK && font_reads == before);
    assert(ui_resource_component(1)->x == 12 && ui_resources_revision() == 2);
    /* Reopen the persisted package as after a restart, including visual fields. */
    ui[16+22*32+8]=0xf4;ui[16+22*32+9]=1; /* Temperature x=500. */
    ui[16+22*32+20]=2;ui[16+3*32+14]=6; /* Red text and a 6px frame. */
    replace(6,ui,ui_length);assert(epd_resources_reload()==RS_OK);
    const ui_component_t *temperature=ui_resource_at(22);
    assert(temperature->x==500&&temperature->foreground==2&&ui_resource_component(4)->h==6);
    before=font_reads;
    ui[16 + 8] = 255; ui[16 + 9] = 127; /* Valid CRC, invalid geometry. */
    replace(6, ui, ui_length);
    assert(epd_resources_apply() == RS_INVALID && !epd_resources_ready() && font_reads == before);
    assert(epd_resources_reload() == RS_INVALID && !epd_resources_load_pending());
    before = font_reads;
    ui[16 + 8] = 10; ui[16 + 9] = 0;
    replace(6, ui, ui_length);
    assert(epd_resources_apply() == RS_OK && font_reads == before);

    uint32_t n;
    assert(resource_store_open(7, &n) == RS_OK && n + 16 < sizeof(fonts));
    assert(resource_store_read(7, 0, fonts, n) == RS_OK);
    /* Relocate all three fonts inside FPK1. No cached physical address may survive. */
    memmove(fonts + 72, fonts + 56, n - 56);
    memset(fonts + 56, 0, 16);
    for (unsigned i = 0; i < 3; ++i)
        resource_put_u32(fonts + 8 + i * 16, resource_get_u32(fonts + 8 + i * 16) + 16);
    replace(7, fonts, n + 16);
    before = font_reads;
    assert(epd_resources_apply() == RS_OK && font_reads > before);
    for (unsigned i = 0; i < 3; ++i) {
        const u8g2_font_source_t *source = font_store_get_source(i);
        uint8_t header[23];
        assert(source && source->read(source->context, 0, header, sizeof(header)) == 0);
        assert(!memcmp(header, fonts + resource_get_u32(fonts + 8 + i * 16), sizeof(header)));
    }
    epd_resources_invalidate_partitions(1U << 1);
    assert(!font_store_get_source(0) && !epd_resources_ready());
    before = font_reads;
    assert(epd_resources_apply() == RS_OK && font_reads > before);
    /* Every failed initialization is explicitly retryable without rewriting a
     * healthy package. A successful font cache is still reused above. */
    for (unsigned p = 0; p < 3U; ++p) {
        todo_items_suspend_display();
        fail_start = p == 0U ? 0x18000U : p == 1U ? 0x4000U : 0x8000U;
        fail_end = fail_start + 0x1000U;
        fail_once = true;
        assert(epd_resources_reload() == RS_IO && epd_resources_load_pending() && !epd_resources_ready() && !fail_once);
        assert(!todo_items_ready());
        assert(epd_resources_prepare_display(true) && epd_resources_ready() && !epd_resources_load_pending());
        assert(todo_items_ready() && todo_items_count() == 1U);
    }
    /* Consumers remain ready after a failed unrelated STATUS/config mount.
     * Starting the next frame must restore the table without reloading fonts. */
    int16_t params[UI_MAX_PARAMS];
    const ui_component_t *component = ui_resource_at(0);
    assert(component && ui_resource_params(component, params));
    fail_start = 0U; fail_end = sizeof(flash); fail_once = true;
    assert(resource_store_mount() == RS_IO && epd_resources_ready());
    before = font_reads;
    resource_store_render_begin();
    assert(ui_resources_retry_init() && calendar_resources_retry_init());
    assert(ui_resource_params(component, params) && resource_store_render_valid());
    assert(font_reads == before);

    uint8_t extended[TODO_ITEMS_HEADER_SIZE + TODO_ITEMS_RECORD_SIZE + TODO_ITEMS_TIMING_TAIL_SIZE] = {0};
    resource_put_u32(extended, TODO_ITEMS_MAGIC);
    extended[4] = TODO_ITEMS_TIMING_VERSION;
    extended[5] = TODO_ITEMS_RECORD_SIZE;
    extended[6] = 1U;
    extended[8] = 7U;
    extended[9] = 32U;
    extended[10] = 3U;
    resource_put_u32(extended + 12, 1U);
    uint8_t *record = extended + TODO_ITEMS_HEADER_SIZE;
    resource_put_u32(record, 1U);
    record[12] = TODO_ITEM_PERMANENT;
    record[13] = 1U;
    record[14] = 'A';
    replace(RS_PART_TODO_ITEMS, extended, sizeof(extended));
    epd_resources_invalidate_partitions(1U << RS_PART_UI_RESOURCES);
    fail_start = RS_OFFSET_UI_RESOURCES; fail_end = fail_start + 1U; fail_once = true;
    assert(!todo_items_init() && !fail_once && todo_items_load_pending());
    /* Retry against the actual six-row layout and reject the seven-row pack. */
    assert(!todo_items_init() && !todo_items_load_pending());
    assert(ui_resources_todo_capacity(58U) == 6U && !todo_items_ready());
    extended[8] = 6U;
    replace(RS_PART_TODO_ITEMS, extended, sizeof(extended));
    epd_resources_invalidate_partitions(1U << RS_PART_UI_RESOURCES);
    fail_once = true;
    assert(!todo_items_init() && todo_items_load_pending());
    assert(epd_resources_defer_retry() == RS_IO && epd_resources_prepare_display(true));
    assert(todo_items_ready() && todo_items_display_limit() == 6U);
    puts("PASS: TODO capacity waits for a valid layout after I/O failure and enforces its row limit");
    puts("PASS: transient font/calendar/UI init retries and cached consumers after mount recovery");
    puts("PASS: selective UI reload, semantic rejection, repair, table invalidation and relocated font sources");
}
