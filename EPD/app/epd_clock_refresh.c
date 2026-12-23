#include "epd_clock_refresh.h"

#include <string.h>

#include "epd_panel.h"
#include "clock_layout.h"
#include "Adafruit_GFX.h"
#include "epd_clock_window.h"
#include "epd_refresh_policy.h"
#include "resource_store.h"
#include "ui_resources.h"

/* Preserve the established window geometry and submit it in bounded strips.
 * Minute carries use one MM window in split mode, two digits in full mode. */
#define EPD_CLOCK_OLD_STRIDE_MAX CLOCK_OLD_WINDOW_STRIDE_MAX
#define EPD_CLOCK_OLD_HEIGHT_MAX 208U

/* Regenerate OLD from the last successfully displayed time, one strip at a
 * time. OLD must survive while the shared GFX page buffer renders NEW. */
static uint8_t s_clock_old_window[512];
static uint32_t s_clock_last_timestamp;
static uint32_t s_clock_layout_revision;
static bool s_clock_last_valid;

typedef struct {
    const epd_model_t *epd;
    const clock_refresh_window_t *strip;
    uint16_t hardware_x;
    uint16_t hardware_y;
    uint16_t rows_drawn;
    bool capture_old;
    bool failed;
} epd_clock_page_ctx_t;

void epd_clock_refresh_invalidate(void)
{
    s_clock_last_valid = false;
}

void epd_clock_refresh_mark_valid(uint32_t timestamp)
{
    uint32_t revision = ui_resources_revision();
    if (revision == 0U) {
        s_clock_last_valid = false;
        return;
    }
    s_clock_last_timestamp = timestamp;
    s_clock_layout_revision = revision;
    s_clock_last_valid = true;
}

bool epd_clock_refresh_is_valid(void)
{
    return s_clock_last_valid && s_clock_layout_revision != 0U &&
           s_clock_layout_revision == ui_resources_revision();
}

/* Both passes must cover the same packed rows in order. */
static void epd_clock_page_cb(void *user_data, uint8_t *black, uint8_t *color,
                              uint16_t x, uint16_t y, uint16_t w, uint16_t h)
{
    (void)color;
    epd_clock_page_ctx_t *ctx = user_data;
    const clock_refresh_window_t *strip = ctx->strip;
    epd_clock_page_push_t page;

    if (ctx->failed) return;
    if (!black || w != strip->w || y != strip->y + ctx->rows_drawn ||
        h > strip->h - ctx->rows_drawn ||
        !epd_clock_map_gfx_page(strip->x, strip->y, ctx->hardware_x, ctx->hardware_y,
                                x, y, w, h, &page)) {
        ctx->failed = true;
        return;
    }

    uint8_t *old = s_clock_old_window + (uint32_t)ctx->rows_drawn * page.src_stride;
    if (ctx->capture_old) {
        memcpy(old, black, (size_t)page.src_stride * h);
    } else {
        ctx->failed = !ctx->epd->drv->diff_push(ctx->epd, page.hw_x, page.hw_y, w, h,
                                              old, black);
    }
    ctx->rows_drawn += h;
}

/* Regenerate OLD/NEW in strips, then trigger one physical window refresh. */
static bool epd_clock_refresh_one(const epd_model_t *epd, uint32_t timestamp,
                                  const clock_refresh_geom_t *geom,
                                  const clock_refresh_window_t *window,
                                  const ui_component_t *clock, const int16_t *style)
{
    const uint16_t w = window->w, h = window->h;
    const uint32_t x = (uint32_t)geom->origin_x + window->x;
    const uint32_t y = (uint32_t)geom->origin_y + window->y;
    const uint16_t width_bytes = w / 8U;
    if ((w & 7U) || width_bytes < 2U || width_bytes > EPD_CLOCK_OLD_STRIDE_MAX ||
        h < 2U || h > EPD_CLOCK_OLD_HEIGHT_MAX ||
        (uint32_t)window->x + w > geom->canvas_w || (uint32_t)window->y + h > geom->canvas_h ||
        x + w > epd->width || y + h > epd->height) {
        return false;
    }

    const uint32_t timestamps[] = {s_clock_last_timestamp, timestamp};
    /* Fit a strip in both OLD storage and one monochrome GFX canvas page.
     * UC8179 requires at least two rows, including the final transfer. */
    uint16_t limit = sizeof(s_clock_old_window) / width_bytes;
    uint16_t page = GFX_PAGE_BUFFER_SIZE * 8U / geom->canvas_w;
    if (limit > page) limit = page;
    for (uint16_t row = 0U; row < h;) {
        uint16_t rows = h - row;
        if (rows > limit) rows = rows == limit + 1U ? limit - 1U : limit;
        const clock_refresh_window_t strip = {window->x, window->y + row, w, rows};

        /* Capture a complete OLD strip before sending any OLD/NEW pairs. */
        for (uint8_t pass = 0U; pass < 2U; ++pass) {
            epd_clock_page_ctx_t ctx = {.epd = epd, .strip = &strip,
                                        .hardware_x = (uint16_t)x, .hardware_y = (uint16_t)(y + row),
                                        .capture_old = pass == 0U};
            if (!DrawGUI_ClockWindow(timestamps[pass], clock, style, &strip, epd_clock_page_cb, &ctx) ||
                ctx.failed || ctx.rows_drawn != rows) {
                return false;
            }
        }
        row += rows;
    }

    return epd->drv->refresh_partial(epd, (uint16_t)x, (uint16_t)y, w, h) && !epd_panel_busy_error(epd);
}

/* 按变化填 1～2 个窗，逐个 OLD/NEW 局刷；任一个失败则放弃。
 * prepare_only 只做资格检查：与真正局刷使用同一套条件，但不绘制、不碰面板。 */
bool epd_clock_refresh_try(const epd_model_t *epd, const gui_data_t *data,
                           bool prepare_only)
{
    if (epd == NULL || epd->drv == NULL || data == NULL ||
        !epd_clock_refresh_is_valid() || !epd_panel_can_partial(epd) ||
        !epd_is_clock_mode(data->mode)) {
        return false;
    }

    /* Preflight and the real attempt each validate the current resource. Only
     * the real attempt keeps the prepared style for its synchronous renders. */
    clock_refresh_geom_t geom;
    int16_t style[UI_MAX_PARAMS];
    resource_store_render_begin();
    const ui_component_t *clock = ui_resources_clock_prepare(data->mode == MODE_CLOCK,
        data->width, data->height, &geom, style);
    if (!clock || !resource_store_render_valid()) {
        epd_clock_refresh_invalidate();
        return false;
    }
    /* OLD/NEW rendering uses the loaded UI resource. Accept only its geometry;
     * a legacy/unknown layout must fall back to a full scene refresh. */
    if (!geom.resource_geometry || !geom.partial_allowed) return false;
    /* The setup overlay shares the clock canvas until the clock is set.
     * Repainting only digits would erase the resource-defined message. */
    if (geom.partial_sync_overlay && data->time_pending) return false;
    if (prepare_only) return true;
    clock_refresh_window_t windows[CLOCK_REFRESH_WINDOWS_MAX];
    const uint8_t n = clock_refresh_resource_windows(&geom, s_clock_last_timestamp, data->timestamp,
                                                     windows, CLOCK_REFRESH_WINDOWS_MAX);
    if (n == 0U) {
        return false;
    }

    for (uint8_t i = 0U; i < n; ++i) {
        if (!epd_clock_refresh_one(epd, data->timestamp, &geom, &windows[i], clock, style)) {
            epd_clock_refresh_invalidate();
            return false;
        }
    }

    s_clock_last_timestamp = data->timestamp;
    s_clock_last_valid = true;
    return true;
}
