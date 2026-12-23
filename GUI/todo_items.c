#include "todo_items.h"
#include "ui_resources.h"

#include <stddef.h>
#include <string.h>

#include "resource_layout.h"
#include "resource_store.h"
#include "font_geometry.h"

/* No text buffer in persistent RAM. Keep one byte per record for display order
 * so the timer and paged renderer can walk the list without sorting.
 */
typedef struct { uint32_t id, start, end; } todo_metadata_t;
static todo_metadata_t m_items[TODO_ITEMS_MAX_RECORDS];
static uint8_t m_flags[TODO_ITEMS_MAX_RECORDS];
static uint8_t m_order[TODO_ITEMS_MAX_RECORDS];
static uint8_t m_count;
static uint8_t m_limit = TODO_ITEMS_DEFAULT_LIMIT;
static uint8_t m_font_size = TODO_ITEMS_DEFAULT_FONT_SIZE;
static uint8_t m_font_slot = 1U;
static uint32_t m_font_key;
static uint8_t m_font_style;
static bool m_extended_font;
static uint32_t m_lead_seconds, m_retain_seconds;
enum { TODO_UNAVAILABLE, TODO_READY, TODO_RETRY };
static volatile uint8_t m_state;
static volatile bool m_snapshot_valid;
static todo_selection_t m_snapshot;
volatile uint32_t todo_next_check;

static bool bytes_zero(const uint8_t *bytes, size_t length)
{
    for (size_t i = 0; i < length; i++) {
        if (bytes[i] != 0U) return false;
    }
    return true;
}

/* Match font_builder.js: printable BMP scalar values, excluding Unicode
 * Control and Format categories. Font glyphs cannot represent non-BMP text.
 */
static bool codepoint_displayable(uint16_t code)
{
    static const uint16_t excluded[][2] = {
        {0x0000U, 0x001FU}, {0x007FU, 0x009FU}, {0x00ADU, 0x00ADU},
        {0x0600U, 0x0605U}, {0x061CU, 0x061CU}, {0x06DDU, 0x06DDU},
        {0x070FU, 0x070FU}, {0x0890U, 0x0891U}, {0x08E2U, 0x08E2U},
        {0x180EU, 0x180EU}, {0x200BU, 0x200FU}, {0x202AU, 0x202EU},
        {0x2060U, 0x2064U}, {0x2066U, 0x206FU}, {0xD800U, 0xDFFFU},
        {0xFEFFU, 0xFEFFU}, {0xFFF9U, 0xFFFBU}, {0xFFFEU, 0xFFFFU},
    };
    for (unsigned i = 0U; i < sizeof(excluded) / sizeof(excluded[0]); i++) {
        if (code < excluded[i][0]) return true;
        if (code <= excluded[i][1]) return false;
    }
    return true;
}

static bool text_valid(const uint8_t *bytes, uint8_t length)
{
    uint8_t at = 0U;
    if (length == 0U || length > TODO_ITEMS_TEXT_MAX) return false;
    while (at < length) {
        uint8_t first = bytes[at++];
        uint16_t code = first;
        if (first >= 0x80U) {
            code = ui_resource_decode_utf8_bmp(bytes + at - 1U, length - at + 1U);
            if (!code) return false;
            at += (first < 0xE0U) ? 1U : 2U;
        }
        if (!codepoint_displayable(code)) return false;
    }
    return true;
}

static bool record_valid(const uint8_t *raw)
{
    uint32_t start = resource_decode_u32(raw + 4U), end = resource_decode_u32(raw + 8U);
    uint8_t flags = raw[12], length = raw[13];
    if (resource_decode_u32(raw) == 0U || (flags & ~(TODO_ITEM_PERMANENT | TODO_ITEM_COMPLETED)) != 0U ||
        !text_valid(raw + 14U, length)) return false;
    if ((flags & TODO_ITEM_PERMANENT) != 0U) {
        if (start != 0U || end != 0U) return false;
    } else if (end <= start) {
        return false;
    }
    return bytes_zero(raw + 14U + length, TODO_ITEMS_RECORD_SIZE - 14U - length);
}

static bool item_before(uint8_t a, uint8_t b)
{
    bool a_permanent = (m_flags[a] & TODO_ITEM_PERMANENT) != 0U;
    bool b_permanent = (m_flags[b] & TODO_ITEM_PERMANENT) != 0U;
    if (a_permanent != b_permanent) return a_permanent;
    if (m_items[a].start != m_items[b].start) return m_items[a].start < m_items[b].start;
    if (m_items[a].end != m_items[b].end) return m_items[a].end < m_items[b].end;
    return m_items[a].id < m_items[b].id;
}

void todo_items_invalidate(void) { m_snapshot_valid = false; }

void todo_items_reset(void)
{
    todo_next_check = 0U;
    /* Hide the list before clearing any metadata visible to the timer. */
    m_state = TODO_UNAVAILABLE;
    todo_items_invalidate();
    m_count = 0U;
    m_limit = TODO_ITEMS_DEFAULT_LIMIT;
    m_font_size = TODO_ITEMS_DEFAULT_FONT_SIZE;
    m_font_slot = 1U; m_font_key = 0U;
    m_font_style = 0U; m_extended_font = false;
    m_lead_seconds = 0U; m_retain_seconds = 0U;
    /* Each published entry is initialized before m_count becomes visible. */
}

static bool todo_load_read(uint32_t offset, void *bytes, size_t length)
{
    rs_result_t result = resource_store_read(RS_PART_TODO_ITEMS, offset, bytes, length);
    if (result == RS_IO) m_state = TODO_RETRY;
    return result == RS_OK;
}

bool todo_items_init(void)
{
    uint8_t header[TODO_ITEMS_HEADER_SIZE];
    uint8_t raw[TODO_ITEMS_RECORD_SIZE];
    uint16_t count;
    uint32_t length;
    uint8_t style = 0U;
    uint16_t lead = 0U, retain = 0U;
    rs_result_t result;

    todo_items_reset();
    result = resource_store_ensure_mounted();
    if (result == RS_OK) {
        result = resource_store_open(RS_PART_TODO_ITEMS, &length);
        if (result == RS_NOT_FOUND) {
            m_state = TODO_READY;
            return true;
        }
    }
    if (result != RS_OK) {
        if (result == RS_IO) m_state = TODO_RETRY;
        return false;
    }
    if (length < TODO_ITEMS_HEADER_SIZE || !todo_load_read(0U, header, sizeof(header)))
        return false;
    count = resource_decode_u16(header + 6U);
    uint8_t version = header[4];
    bool timing = version == TODO_ITEMS_TIMING_VERSION;
    bool typography = version == TODO_ITEMS_TYPOGRAPHY_VERSION;
    bool custom = header[10] == 3U;
    uint8_t tail_size = timing ? TODO_ITEMS_TIMING_TAIL_SIZE : (typography ? 1U : 0U);
    const u8g2_font_placeholder_t *metrics = todo_font_metrics_for_size(header[9]);
    uint32_t tail = TODO_ITEMS_HEADER_SIZE + (uint32_t)count * TODO_ITEMS_RECORD_SIZE;
    if (resource_decode_u32(header) != TODO_ITEMS_MAGIC || version < TODO_ITEMS_VERSION || version > TODO_ITEMS_TIMING_VERSION ||
        header[5] != TODO_ITEMS_RECORD_SIZE || count > TODO_ITEMS_MAX_RECORDS ||
        header[8] < 1U || header[8] > TODO_ITEMS_MAX_VISIBLE ||
        header[11] > TODO_ITEMS_TEXT_MAX ||
        /* V1 forbids custom fonts, V2/V3 require one, V4 allows either.
         * Built-in fonts reserve all six bytes, including the font key. */
        (custom ? (version == TODO_ITEMS_VERSION || resource_decode_u32(header + 12U) == 0U)
                : ((!timing && version != TODO_ITEMS_VERSION) || !bytes_zero(header + 10U, 6U))) ||
        length != tail + header[11] + tail_size)
        return false;
    if (tail_size != 0U) {
        if (!todo_load_read(tail, raw, tail_size) ||
            (raw[0] & ~(TODO_FONT_BOLD | TODO_FONT_ITALIC)) != 0U) return false;
        style = raw[0];
        if (timing) {
            lead = resource_decode_u16(raw + 1U); retain = resource_decode_u16(raw + 3U);
            if (lead > TODO_ITEMS_MAX_TIMING_MINUTES || retain > TODO_ITEMS_MAX_TIMING_MINUTES) return false;
        }
    }
    bool extended = header[9] > 12U || style != 0U;
    if (extended) {
        if ((!typography && !timing) || !custom || metrics == NULL) return false;
        uint8_t capacity = ui_resources_todo_capacity((uint8_t)metrics->max_char_height);
        if (capacity == UI_TODO_CAPACITY_RETRY) {
            m_state = TODO_RETRY;
            return false;
        }
        if (header[8] > capacity) return false;
    } else if (typography || (header[9] != 9U && header[9] != 12U) || (custom && header[11] == 0U)) {
        return false;
    }
    /* The web uses the font name. The MCU only needs its length and the font key. */
    for (unsigned i = 0U; i < count; i++) {
        if (!todo_load_read(TODO_ITEMS_HEADER_SIZE + (uint32_t)i * TODO_ITEMS_RECORD_SIZE,
                            raw, sizeof(raw)) || !record_valid(raw)) return false;
        uint32_t id = resource_decode_u32(raw);
        for (unsigned j = 0U; j < i; j++) {
            if (m_items[j].id == id) return false;
        }
        m_items[i].id = id;
        m_items[i].start = resource_decode_u32(raw + 4U);
        m_items[i].end = resource_decode_u32(raw + 8U);
        m_flags[i] = raw[12];
        unsigned at = i;
        while (at > 0U && item_before((uint8_t)i, m_order[at - 1U])) {
            m_order[at] = m_order[at - 1U];
            at--;
        }
        m_order[at] = (uint8_t)i;
    }
    m_limit = header[8];
    m_font_size = header[9];
    m_font_slot = custom ? 3U : (m_font_size == 9U ? 0U : 1U);
    m_font_key = custom ? resource_decode_u32(header + 12U) : 0U;
    m_extended_font = extended;
    m_font_style = style;
    m_lead_seconds = (uint32_t)lead * 60U; m_retain_seconds = (uint32_t)retain * 60U;
    m_count = (uint8_t)count;
    /* A corrupt record never publishes an earlier, partially read list. */
    m_state = TODO_READY;
    return true;
}

bool todo_items_ready(void) { return m_state == TODO_READY; }
bool todo_items_load_pending(void) { return m_state == TODO_RETRY; }
void todo_items_suspend_display(void) { m_state = TODO_UNAVAILABLE; todo_items_invalidate(); }
uint8_t todo_items_count(void) { return todo_items_ready() ? m_count : 0U; }
uint8_t todo_items_remaining_count(void)
{
    uint8_t count = todo_items_count(), remaining = count;
    for (uint8_t index = 0; index < count; ++index) {
        if (m_flags[index] & TODO_ITEM_COMPLETED) --remaining;
    }
    return remaining;
}
uint8_t todo_items_font_size(void) { return m_font_size; }
uint8_t todo_items_font_slot(void) { return m_font_slot; }
uint32_t todo_items_font_key(void) { return m_font_key; }
uint8_t todo_items_font_style(void) { return m_font_style; }
bool todo_items_extended_font(void) { return m_extended_font; }
uint16_t todo_items_lead_minutes(void) { return (uint16_t)(m_lead_seconds / 60U); }
uint16_t todo_items_retain_minutes(void) { return (uint16_t)(m_retain_seconds / 60U); }
uint8_t todo_items_display_limit(void) { return m_limit; }

bool todo_items_read(uint8_t index, todo_item_t *item)
{
    uint8_t raw[TODO_ITEMS_RECORD_SIZE];
    if (item == NULL) return false;
    memset(item, 0, sizeof(*item));
    if (!todo_items_ready() || index >= m_count ||
        resource_store_read(RS_PART_TODO_ITEMS,
            TODO_ITEMS_HEADER_SIZE + (uint32_t)index * TODO_ITEMS_RECORD_SIZE,
            raw, sizeof(raw)) != RS_OK || !record_valid(raw) ||
        resource_decode_u32(raw) != m_items[index].id || resource_decode_u32(raw + 4U) != m_items[index].start ||
        resource_decode_u32(raw + 8U) != m_items[index].end || raw[12] != m_flags[index])
        return false;
    item->id = m_items[index].id;
    item->start = m_items[index].start;
    item->end = m_items[index].end;
    item->flags = m_flags[index];
    memcpy(item->text, raw + 14U, raw[13]);
    return true;
}

todo_phase_t todo_items_phase(uint8_t index, uint32_t now)
{
    if (!todo_items_ready() || index >= m_count) return TODO_PHASE_HIDDEN;
    return todo_phase_at(m_flags[index], m_items[index].start, m_items[index].end, now,
                         m_lead_seconds, m_retain_seconds, NULL);
}

uint8_t todo_items_daily_count(uint32_t now)
{
    uint8_t count = 0U;
    uint32_t day_start = now - now % 86400U;
    /* The last representable day ends beyond UINT32_MAX; do not wrap its end
     * back to the epoch and incorrectly exclude its scheduled items.
     */
    bool final_day = day_start > UINT32_MAX - 86400U;
    uint32_t day_end = final_day ? UINT32_MAX : day_start + 86400U;
    uint32_t lead = m_lead_seconds;
    uint32_t retain = m_retain_seconds;
    if (!todo_items_ready()) return 0U;
    for (uint8_t i = 0U; i < m_count; i++) {
        if ((m_flags[i] & TODO_ITEM_COMPLETED) != 0U) continue;
        uint32_t start = m_items[i].start > lead ? m_items[i].start - lead : 0U;
        if ((m_flags[i] & TODO_ITEM_PERMANENT) != 0U ||
            ((m_items[i].end > day_start || day_start - m_items[i].end < retain) &&
             (final_day || start < day_end))) count++;
    }
    return count;
}

bool todo_items_select(uint32_t now, bool time_valid, todo_selection_t *selection)
{
    if (selection == NULL) return false;
    memset(selection, 0, sizeof(*selection));
    if (!todo_items_ready()) return false;
    uint32_t next = now + 60U;
    for (uint8_t i = 0U; i < m_count; i++) {
        uint8_t index = m_order[i];
        if (!time_valid && !(m_flags[index] & TODO_ITEM_PERMANENT)) break;
        todo_phase_t phase = todo_phase_at(m_flags[index], m_items[index].start, m_items[index].end,
                                           now, m_lead_seconds, m_retain_seconds, &next);
        if (phase == TODO_PHASE_HIDDEN) continue;
        selection->active_count++;
        if (selection->count >= m_limit) continue;
        uint8_t row = selection->count++;
        selection->index[row] = index;
        selection->id[row] = m_items[index].id;
        selection->phase[row] = (uint8_t)phase;
    }
    todo_next_check = next;
    selection->queued_count = (uint8_t)(selection->active_count - selection->count);
    selection->daily_count = time_valid ? todo_items_daily_count(now) : selection->active_count;
    return true;
}

bool todo_items_selection_changed(uint32_t now)
{
    /* Selection clears every byte before inserting rows. Assert that this
     * representation contains no padding before comparing its empty slots.
     */
    typedef char selection_without_padding[
        sizeof(todo_selection_t) == 4U + 6U * TODO_ITEMS_MAX_VISIBLE ? 1 : -1];
    (void)sizeof(selection_without_padding);
    todo_selection_t selection;
    if (!todo_items_select(now, true, &selection) || !m_snapshot_valid) return true;
    /* The heading shows visible/daily counts only. A task entering or leaving
     * the hidden queue does not change pixels while the visible rows stay the
     * same, so do not spend a full panel refresh on these bookkeeping counts. */
    selection.active_count = m_snapshot.active_count;
    selection.queued_count = m_snapshot.queued_count;
    return memcmp(&selection, &m_snapshot, sizeof(selection)) != 0;
}

void todo_items_successful_refresh(uint32_t now)
{
    todo_selection_t selection;
    if (!todo_items_select(now, true, &selection)) return;
    m_snapshot_valid = false;
    m_snapshot = selection;
    m_snapshot_valid = true;
}
