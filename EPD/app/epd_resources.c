#include "epd_resources.h"
#include "epd_features.h"
#include "font_store.h"
#include "fonts.h"
#include "calendar_resources.h"
#include "ui_resources.h"
#include "resource_layout.h"
#if EPD_FEATURE_TODO
#include "todo_items.h"
#endif

/* Main publishes activation state; the scheduling timer only reads it. */
static volatile uint8_t m_result = RS_NOT_FOUND;

void epd_resources_invalidate(void)
{
    epd_resources_invalidate_partitions(UINT16_MAX);
}

void epd_resources_invalidate_partitions(uint16_t changed)
{
    if (changed & (1U << RS_PART_PARTITION_TABLE)) changed = UINT16_MAX;
#if EPD_FEATURE_TODO
    /* Maintenance blocks display work while active. Preserve an outstanding
     * read retry if LEAVE exits before validating the updated resources. */
    if (m_result != RS_IO) m_result = RS_NOT_FOUND;
#else
    m_result = RS_NOT_FOUND;
#endif
#if GUI_USE_EXTERNAL_FONTS
    if (changed & (1U << RS_PART_FONTS)) font_store_invalidate();
#endif
    if (changed & (1U << RS_PART_CALENDAR_RESOURCES)) calendar_resources_invalidate();
    if (changed & (1U << RS_PART_UI_RESOURCES)) ui_resources_invalidate();
}

static rs_result_t load_required_resources(void)
{
    /* Validate the partition table once per activation. Consumers reuse it via
     * ensure_mounted(), but still verify each package with its own CRC. */
    rs_result_t result = resource_store_mount();
    if (result != RS_OK) return result;
#if EPD_FEATURE_TODO
    resource_store_render_begin();
#endif
#if GUI_USE_EXTERNAL_FONTS
    if (font_store_retry_init() != NRF_SUCCESS) return RS_IO;
    for (unsigned slot = 0; slot < FONT_STORE_SLOT_COUNT; ++slot)
        if (font_store_get_source((font_store_slot_t)slot) == NULL)
            return resource_store_io_failed() ? RS_IO : RS_NOT_FOUND;
#elif !GUI_INCLUDE_INTERNAL_FONTS
    return RS_NOT_FOUND;
#endif
    if (!calendar_resources_retry_init() || !ui_resources_retry_init()) {
#if EPD_FEATURE_TODO
        if (resource_store_io_failed()) return RS_IO;
#endif
        return RS_INVALID;
    }
    return RS_OK;
}

rs_result_t epd_resources_apply(void)
{
    rs_result_t result = load_required_resources();
#if EPD_FEATURE_TODO
    /* A BLE activation can finish boot recovery before the display worker. */
    if (result == RS_OK && epd_resources_load_pending() && !todo_items_ready())
        (void)todo_items_init();
#endif
    m_result = (uint8_t)result;
    return result;
}

bool epd_resources_ready(void) { return m_result == RS_OK; }

#if EPD_FEATURE_TODO
rs_result_t epd_resources_defer_retry(void)
{
    m_result = RS_IO;
    return RS_IO;
}

bool epd_resources_load_pending(void) { return m_result == RS_IO; }

bool epd_resources_prepare_display(bool todo_mode)
{
    if (epd_resources_load_pending()) {
        if (epd_resources_apply() == RS_IO) return false;
    } else if (todo_mode && todo_items_load_pending()) {
        (void)todo_items_init();
    }
    return !todo_mode || !todo_items_load_pending();
}
#endif

rs_result_t epd_resources_reload(void)
{
    epd_resources_invalidate();
#if EPD_FEATURE_TODO
    todo_items_suspend_display();
    (void)epd_resources_defer_retry();
#endif
    return epd_resources_apply();
}
