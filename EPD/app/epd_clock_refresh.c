#include "epd_clock_refresh.h"

#include "epd_panel.h"
#include "clock_layout.h"
#include "Adafruit_GFX.h"
#include "epd_refresh_policy.h"
#include "resource_store.h"
#include "ui_resources.h"

/* Preserve the established window geometry and submit it in bounded strips.
 * Minute carries use one MM window in split mode, two digits in full mode. */
#define EPD_CLOCK_OLD_STRIDE_MAX CLOCK_OLD_WINDOW_STRIDE_MAX
#define EPD_CLOCK_OLD_HEIGHT_MAX 208U

/* The two aligned strips share the monochrome page until diff_push returns. */
_Static_assert(GUI_CLOCK_STRIP_BYTES >= 3U * EPD_CLOCK_OLD_STRIDE_MAX,
               "Need room to split a final single row into two valid strips");
static uint32_t s_clock_last_timestamp;
static uint32_t s_clock_layout_revision;
static bool s_clock_last_valid;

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
    if (((x | w) & 7U) || width_bytes < 2U || width_bytes > EPD_CLOCK_OLD_STRIDE_MAX ||
        h < 2U || h > EPD_CLOCK_OLD_HEIGHT_MAX ||
        (uint32_t)window->x + w > geom->canvas_w || (uint32_t)window->y + h > geom->canvas_h ||
        x + w > epd->width || y + h > epd->height) {
        return false;
    }

    uint8_t *old = GFX_get_buffer();
    uint8_t *next = old + GUI_CLOCK_STRIP_BYTES;
    /* OLD and NEW use the same packed stride. Leave at least two rows
     * for the final UC8179 transfer even when the remainder would be one. */
    const uint16_t limit = GUI_CLOCK_STRIP_BYTES / width_bytes;
    for (uint16_t row = 0U; row < h;) {
        uint16_t rows = h - row;
        if (rows > limit) rows = rows == limit + 1U ? limit - 1U : limit;
        const clock_refresh_window_t strip = {window->x, window->y + row, w, rows};

        if (DrawGUI_ClockStrip(s_clock_last_timestamp, clock, style, &strip, old) != rows ||
            DrawGUI_ClockStrip(timestamp, clock, style, &strip, next) != rows ||
            !epd->drv->diff_push(epd, x, y + row, w, rows, old, next))
            return false;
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
