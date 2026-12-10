/* Resource-driven widgets and fixed Lite layouts. Included once by GUI.c. */
#if EPD_IS_LITE
#include "builtin_calendar_resources.h"
#endif

#ifndef UI_BINDING_ENABLED
#if EPD_IS_LITE
#define UI_BINDING_ENABLED(token) ((BUILTIN_CALENDAR_TOKEN_MASK & (1UL << (token))) != 0U)
#else
#define UI_BINDING_ENABLED(token) 1
#endif
#endif

static uint16_t ui_color(uint8_t color) {
    return color == 1U ? GFX_WHITE : color == 2U ? GFX_RED : GFX_BLACK;
}

static void DrawClockFace(Adafruit_GFX *gfx, const tm_t *tm, const ui_component_t *c,
                          const int16_t *s, bool local) {
    ui_clock_layout_t layout;
    ui_resource_clock_layout(c, s, &layout);
    int scale = c->value0, step = layout.step, block = layout.block;
    int x = layout.x + (local ? 0 : c->x), y = layout.y + (local ? 0 : c->y);
    int minute = layout.minute;
    const uint8_t digits[] = {tm->tm_hour / 10, tm->tm_hour % 10, tm->tm_min / 10, tm->tm_min % 10};
    for (uint8_t n = 0; n < 4; n++)
        for (uint8_t seg = 0; seg < 7; seg++) {
            const int16_t *a = s + UI_CLOCK_SEGMENT_0_X_SCALE + 5U * seg;
            uint16_t color = ui_color(
                (s[UI_CLOCK_DIGIT_0 + digits[n]] & (1U << seg)) ? c->foreground : c->background);
            Draw7Segment(gfx,
                         x + (n < 2 ? n * step : minute + (n - 2) * step) + a[0] * scale + a[1],
                         y + a[2] * scale + a[3], scale, s[UI_CLOCK_HORIZONTAL_LENGTH] * scale,
                         s[UI_CLOCK_VERTICAL_LENGTH] * scale, a[4] != 0, color);
        }
    for (uint8_t i = 0; i < 2; i++)
        GFX_fillRect(gfx, x + block + s[UI_CLOCK_HOUR_GAP] * scale,
                     y + s[UI_CLOCK_COLON_TOP + 2U * i] * scale / 2 +
                         s[UI_CLOCK_COLON_TOP_BIAS + 2U * i],
                     s[UI_CLOCK_COLON_WIDTH] * scale, s[UI_CLOCK_COLON_HEIGHT] * scale,
                     ui_color(c->foreground));
}

#if EPD_FEATURE_TODO
static void DrawTodo(Adafruit_GFX *gfx, const gui_data_t *data, const ui_component_t *c,
                     const int16_t *s) {
    todo_selection_t selection;
    char message[UI_TEXT_BYTES];
    const gui_font_id_t font = (gui_font_id_t)todo_items_font_slot();
    const gui_font_metrics_t *metrics = GUI_GetFontMetrics(font);
    /* 以下布局变量提前声明并稍后赋值，避免 goto invalid 跳过初始化（ARMCC #546）。 */
    int16_t row_height;
    bool extended;
    int16_t text_x;
    int16_t first;
    int16_t line;
    int16_t marker_y;
    int16_t descent;
    int16_t wrap_height;
    int16_t column_width;
    const int16_t column_gap = 48;
    int16_t text_inset;
    uint8_t columns;
    uint8_t rows;
    bool two_lines;
    if (!ui_resource_text(c, 2, m_todo_ellipsis, sizeof(m_todo_ellipsis))) {
        s_render_valid = false;
        return;
    }
    if (font == GUI_FONT_TODO &&
        !GUI_TodoFontMatches(todo_items_font_size(), todo_items_font_key()))
        todo_items_suspend_display();
    gui_set_font(gfx, font);
    GFX_setTextColor(gfx, ui_color(s[UI_TODO_TEXT_COLOR]), ui_color(c->background));
    if (!todo_items_select(data->timestamp, !data->todo_time_pending, &selection)) {
        s_render_valid = false;
        return;
    }
    if (!selection.count) {
        gui_set_font(gfx, (gui_font_id_t)c->font_primary);
        if (ui_resource_text(c, 0, message, sizeof(message))) {
            const char *cursor = message;
            int16_t inset = 0;
            int16_t y = c->y + s[UI_TODO_EMPTY_BASELINE];
            if (data->mode == MODE_TODO && c->h >= 80) {
                y = c->y + c->h / 2;
                const gui_font_metrics_t *empty_font = GUI_GetFontMetrics((gui_font_id_t)c->font_primary);
                if (empty_font && !gui_page_hits(gfx, y - empty_font->max_char_height,
                                                y + empty_font->max_char_height))
                    return;
                int16_t width = todo_text_width(gfx, message);
                if (width < c->w) inset = (c->w - width) / 2;
            }
            GFX_setCursor(gfx, c->x + inset, y);
            DrawTodoText(gfx, &cursor, c->w - inset, true, false, s);
        } else
            s_render_valid = false;
        return;
    }
    if (!metrics) goto invalid;
    extended = todo_items_extended_font() || metrics->max_char_height > 16;
    columns = data->mode == MODE_TODO && selection.count >= 4U && c->w >= 680 &&
              metrics->max_char_height <= 36 ? 2U : 1U;
    rows = data->mode == MODE_TODO ? (selection.count + columns - 1U) / columns
                                  : todo_items_display_limit();
    column_width = columns == 2U ? (c->w - column_gap) / 2 : c->w;
    row_height = c->h / rows;
    if (columns == 2U && row_height > 136) row_height = 136;
    if (row_height < metrics->max_char_height + s[UI_TODO_ROW_PADDING]) goto invalid;
    text_inset = s[UI_TODO_TEXT_INSET];
    first = s[UI_TODO_BASELINE];
    line = s[UI_TODO_LINE_STEP];
    marker_y = s[UI_TODO_MARKER_Y];
    descent = metrics->max_char_height - metrics->ascent;
    if (descent < -metrics->y_offset) descent = -metrics->y_offset;
    wrap_height = s[UI_TODO_LEGACY_TWO_LINE] + descent;
    if (extended) {
        if (metrics->x_offset < 0)
            text_inset -= metrics->x_offset;
        first = metrics->ascent + s[UI_TODO_TEXT_TOP];
        line = metrics->max_char_height + s[UI_TODO_LINE_GAP];
        marker_y = s[UI_TODO_TEXT_TOP] + (metrics->max_char_height - s[UI_TODO_MARKER_SIZE]) / 2;
        wrap_height = 2 * metrics->max_char_height + s[UI_TODO_TWO_LINE_PADDING];
    }
    if (text_inset >= column_width) goto invalid;
    two_lines = row_height >= wrap_height && s[UI_TODO_MAX_LINES] > 1;
    if (two_lines && columns == 1U) {
        /* Keep space for a wrapped title without stretching sparse rows. */
        int16_t used = first + line + descent;
        if (used < marker_y + s[UI_TODO_MARKER_SIZE]) used = marker_y + s[UI_TODO_MARKER_SIZE];
        if (used < wrap_height) used = wrap_height;
        used += s[UI_TODO_ROW_PADDING];
        if (row_height > used) row_height = used;
    }
    if (columns == 2U) {
        /* Align both columns to the same two-line text area. */
        int16_t space = row_height - first - (two_lines ? line : 0) - descent;
        if (space > 0) {
            first += space / 2;
            marker_y += space / 2;
        }
    }
    for (uint8_t index = 0; index < selection.count; index++) {
        int16_t y = c->y + (index / columns) * row_height;
        if (!gui_page_hits(gfx, y, y + row_height))
            continue;
        int16_t x = c->x + ((columns == 2U && (index & 1U)) ? column_width + column_gap : 0);
        text_x = x + text_inset;
        gfx->clip_left = x;
        gfx->clip_right = x + column_width;
        gfx->clip_top = y;
        gfx->clip_bottom = y + row_height;
        todo_item_t item;
        if (!todo_items_read(selection.index[index], &item)) {
            s_render_valid = false;
            continue;
        }
        int16_t size = s[UI_TODO_MARKER_SIZE], mark = y + marker_y;
        bool active = selection.phase[index] == TODO_PHASE_ACTIVE;
        bool expired = selection.phase[index] == TODO_PHASE_EXPIRED;
        uint16_t ink = ui_color(c->foreground);
        uint16_t color = active ? ui_color(s[UI_TODO_ACTIVE_COLOR])
                         : expired ? ui_color(s[UI_TODO_EXPIRED_COLOR]) : ink;
        if ((item.flags & TODO_ITEM_RESIDENT) && s[UI_TODO_RESIDENT_FILL]) {
            GFX_fillRect(gfx, x, mark, size, size, ink);
        } else {
            GFX_drawRect(gfx, x, mark, size, size, color);
            if (active && size > 3) {
                GFX_drawRect(gfx, x + 1, mark + 1, size - 2, size - 2, color);
            } else if (expired && size >= 7) {
                /* A short dash distinguishes a retained item from an upcoming one. */
                int16_t inset = size / 3;
                GFX_fillRect(gfx, x + inset, mark + size / 2 - 1, size - 2 * inset, 2, color);
            }
        }
        const char *cursor = item.text;
        GFX_setCursor(gfx, text_x, y + first);
        bool strike = expired && s[UI_TODO_STRIKE];
        DrawTodoText(gfx, &cursor, column_width - text_inset, !two_lines, strike, s);
        if (two_lines && *cursor) {
            GFX_setCursor(gfx, text_x, y + first + line);
            DrawTodoText(gfx, &cursor, column_width - text_inset, true, strike, s);
        }
        if (columns == 2U && index + 2U < selection.count)
            GFX_drawFastHLine(gfx, x, y + row_height - 1, column_width, ink);
    }
    return;
invalid:
    todo_items_suspend_display();
    s_render_valid = false;
}
#endif /* EPD_FEATURE_TODO */

#if !defined(EPD_PROFILE_SSD1619_420)
/* Battery percentage for the {battery} text token (0..100, no '%'). The
 * integer curve mirrors html/js/ui_tools/ui_preview.js case 'battery'; keep
 * both formulas in sync. 100 mV-scale samples: 1705 -> 100 %, 1584 -> 28 %,
 * 1360 -> 4 %, 1136 -> 0 %. */
static inline uint8_t ui_battery_percent(uint16_t voltage_mv) {
    const uint16_t sample = (uint16_t)(((uint32_t)voltage_mv * 2047U) / 3600U);
    if (sample > 1705U) return 100U;
    if (sample > 1584U) return (uint8_t)(28U + (sample - 1584U) * 72U / (1705U - 1584U));
    if (sample > 1360U) return (uint8_t)(4U + (sample - 1360U) * 24U / (1584U - 1360U));
    if (sample > 1136U) return (uint8_t)((sample - 1136U) * 4U / (1360U - 1136U));
    return 0U;
}

static void ui_binding(uint8_t token, char *out, uint16_t size, const tm_t *tm,
                       const struct Lunar_Date *lunar, const gui_data_t *data,
                       const int16_t *style) {
    const char *text = NULL;
    int number = 0;
    uint8_t padding = 1;
    switch (token) {
    case UI_TOKEN_YEAR:
        if (UI_BINDING_ENABLED(UI_TOKEN_YEAR)) number = tm->tm_year + YEAR0;
        break;
    case UI_TOKEN_MONTH:
        if (UI_BINDING_ENABLED(UI_TOKEN_MONTH)) number = tm->tm_mon + 1;
        break;
    case UI_TOKEN_MONTH2:
        if (UI_BINDING_ENABLED(UI_TOKEN_MONTH2)) {
            number = tm->tm_mon + 1;
            padding = 2;
        }
        break;
    case UI_TOKEN_DAY:
        if (UI_BINDING_ENABLED(UI_TOKEN_DAY)) number = tm->tm_mday;
        break;
    case UI_TOKEN_DAY2:
        if (UI_BINDING_ENABLED(UI_TOKEN_DAY2)) {
            number = tm->tm_mday;
            padding = 2;
        }
        break;
    case UI_TOKEN_WEEKDAY:
        if (UI_BINDING_ENABLED(UI_TOKEN_WEEKDAY)) text = LUNAR_WeekdayName(tm->tm_wday);
        break;
    case UI_TOKEN_LUNAR_MONTH:
        if (UI_BINDING_ENABLED(UI_TOKEN_LUNAR_MONTH)) {
            format_lunar_month(out, LUNAR_LeapName(lunar->IsLeap), LUNAR_MonthName(lunar->Month));
            return;
        }
        break;
    case UI_TOKEN_LUNAR_DAY:
        if (UI_BINDING_ENABLED(UI_TOKEN_LUNAR_DAY)) text = LUNAR_DateName(lunar->Date);
        break;
    case UI_TOKEN_STEM:
        if (UI_BINDING_ENABLED(UI_TOKEN_STEM)) text = LUNAR_StemName(LUNAR_GetStem(lunar));
        break;
    case UI_TOKEN_BRANCH:
        if (UI_BINDING_ENABLED(UI_TOKEN_BRANCH)) text = LUNAR_BranchName(LUNAR_GetBranch(lunar));
        break;
    case UI_TOKEN_ZODIAC:
        if (UI_BINDING_ENABLED(UI_TOKEN_ZODIAC)) text = LUNAR_ZodiacName(LUNAR_GetZodiac(lunar));
        break;
    case UI_TOKEN_WEEK:
        if (UI_BINDING_ENABLED(UI_TOKEN_WEEK))
            number = GetWeekOfYear(tm->tm_year, tm->tm_mon, tm->tm_mday, tm->tm_wday);
        break;
    case UI_TOKEN_TEMPERATURE:
        if (UI_BINDING_ENABLED(UI_TOKEN_TEMPERATURE)) number = data->temperature;
        break;
    case UI_TOKEN_BATTERY:
        if (UI_BINDING_ENABLED(UI_TOKEN_BATTERY)) number = (int)ui_battery_percent(data->voltage_mv);
        break;
    case UI_TOKEN_VOLTAGE: {
        if (!UI_BINDING_ENABLED(UI_TOKEN_VOLTAGE)) break;
        uint16_t factor = 1U;
        uint8_t decimals = style[UI_TEXT_VOLTAGE_DECIMALS];
        for (uint8_t i = 0; i < decimals; i++)
            factor *= 10U;
        unsigned value = ((uint32_t)data->voltage_mv * factor + 500U) / 1000U;
        size_t pos = gui_format_int(out, size, value / factor, 1);
        if (decimals) {
            out[pos++] = '.';
            gui_format_int(out + pos, size - pos, value % factor, decimals);
        }
        return;
    }
    case UI_TOKEN_SSID:
        if (UI_BINDING_ENABLED(UI_TOKEN_SSID)) text = data->ssid;
        break;
    case UI_TOKEN_NAME_TAIL: {
        if (!UI_BINDING_ENABLED(UI_TOKEN_NAME_TAIL)) break;
        text = data->ssid;
        unsigned count = 0;
        for (const uint8_t *p = (const uint8_t *)text; *p; p++)
            if ((*p & 0xc0U) != 0x80U)
                count++;
        unsigned keep = style[UI_TEXT_NAME_TAIL];
        while (*text && count > keep) {
            ++text;
            while (((uint8_t)*text & 0xc0U) == 0x80U)
                ++text;
            --count;
        }
        break;
    }
    case UI_TOKEN_JIEQI:
    case UI_TOKEN_JIEQI_DAYS: {
        if (!UI_BINDING_ENABLED(UI_TOKEN_JIEQI) && !UI_BINDING_ENABLED(UI_TOKEN_JIEQI_DAYS)) break;
        uint8_t days = 0, jq = GetJieQiStr(tm->tm_year + YEAR0, tm->tm_mon + 1, tm->tm_mday, &days);
        if (token == UI_TOKEN_JIEQI)
            text = LUNAR_JieQiName(jq % 24);
        else
            number = days;
        break;
    }
#if EPD_FEATURE_TODO
    case UI_TOKEN_TODO_COUNT:
    case UI_TOKEN_TODO_DAILY: {
        todo_selection_t selection;
        if (!todo_items_select(data->timestamp, !data->todo_time_pending, &selection)) {
            s_render_valid = false;
            out[0] = 0;
            return;
        }
        number = token == UI_TOKEN_TODO_COUNT ? selection.count : selection.daily_count;
        break;
    }
#endif
    default:
        break;
    }
    if (text)
        clock_text_append(out, size, 0, text);
    else
        gui_format_int(out, size, number, padding);
}

/* Run the same template twice: first measure advances with its font switches,
 * then draw at the configured anchor. No sensor/time-dependent sample widths. */
static void DrawResourceText(Adafruit_GFX *gfx, const ui_component_t *c, const tm_t *tm,
                             const struct Lunar_Date *lunar, const gui_data_t *data,
                             const int16_t *style) {
    char source[UI_TEXT_BYTES], value[96];
    if (!ui_resource_text(c, 0, source, sizeof(source))) {
        s_render_valid = false;
        return;
    }
#if EPD_FEATURE_TODO
    /* The installed default title already has room for both counts. Keep
     * custom labels and titles whose fonts or geometry cannot fit the ratio. */
    if (c->id == UI_COMP_TODO_TITLE && (data->mode == MODE_TODO || data->mode == MODE_TODO_CALENDAR) &&
        todo_items_ready() && (!strcmp(source, "T O D O") || !strcmp(source, "TODO"))) {
        memcpy(value, "TODO ", 5);
        size_t used = 5 + gui_format_int(value + 5, sizeof(value) - 5, todo_items_remaining_count(), 1);
        value[used++] = '/';
        used += gui_format_int(value + used, sizeof(value) - used, todo_items_count(), 1);
        gui_set_font(gfx, (gui_font_id_t)c->font_primary);
        int16_t advance;
        todo_text_extent(gfx, value, NULL, &advance);
        gfx_text_bounds_t bounds;
        if (advance <= c->w && GFX_getUTF8Bounds(gfx, value, &bounds)) {
            int16_t left = c->align == 1 ? (c->w - advance) / 2 : c->align == 2 ? c->w - advance : 0;
            if (left + bounds.left >= 0 && left + bounds.right <= c->w &&
                style[UI_TEXT_BASELINE] + bounds.top >= 0 && style[UI_TEXT_BASELINE] + bounds.bottom <= c->h)
                memcpy(source, value, used + 1);
        }
    }
#endif
    int16_t width = 0;
    for (uint8_t pass = 0; pass < 2; pass++) {
        gui_set_font(gfx, (gui_font_id_t)c->font_primary);
        GFX_setFontMode(gfx, 1);
        GFX_setTextColor(gfx, ui_color(c->foreground), ui_color(c->background));
        int16_t x = c->x + (c->align == 1 ? (c->w - width) / 2 : c->align == 2 ? c->w - width : 0);
        GFX_setCursor(gfx, pass ? x : 0, c->y + style[UI_TEXT_BASELINE]);
        uint8_t *p = (uint8_t *)source;
        while (*p) {
            uint8_t op = *p;
            if (op == 2 || op == 3) {
                uint8_t n = p[1];
                p += 2;
                if (op == 2) {
                    gui_set_font(gfx, (gui_font_id_t)(&c->font_primary)[n]);
                    GFX_setFontMode(gfx, 1);
                } else
                    GFX_setTextColor(gfx, ui_color(n), ui_color(c->background));
                continue;
            }
            char *text;
            uint8_t *end = NULL, saved = 0;
            if (op == 1) {
#if EPD_IS_LITE
                /* A built-in lunar label has no valid text outside the data window. */
                if (!lunar->Year && p[1] >= UI_TOKEN_LUNAR_MONTH && p[1] <= UI_TOKEN_ZODIAC)
                    return;
#endif
                ui_binding(p[1], value, sizeof(value), tm, lunar, data, style);
                text = value;
                p += 2;
            } else {
                text = (char *)p;
                while (*p >= 4)
                    ++p;
                end = p;
                saved = *end;
                *end = 0;
            }
            if (pass)
                GFX_puts(gfx, text);
            else {
#if EPD_FEATURE_TODO
                int16_t advance;
                todo_text_extent(gfx, text, NULL, &advance);
                gfx->tx += advance;
#else
                gfx->tx += GFX_getUTF8Advance(gfx, text);
#endif
            }
            if (end)
                *end = saved;
        }
        if (!pass)
            width = gfx->tx;
    }
}

#else
static void calendar_420_number(Adafruit_GFX *gfx, unsigned value)
{
    char digits[6];
    GFX_write(gfx, digits, gui_format_int(digits, sizeof(digits), value, 1U));
}

static void DrawCalendar420Header(Adafruit_GFX *gfx, const tm_t *tm,
                                  const struct Lunar_Date *lunar, const gui_data_t *data)
{
    GFX_setCursor(gfx, 10, 26);
    GFX_setFont(gfx, u8g2_font_helvB18_tn);
    GFX_setTextColor(gfx, GFX_RED, GFX_WHITE);
    calendar_420_number(gfx, tm->tm_year + YEAR0);
    GFX_setFont(gfx, u8g2_font_wqy12_t_lunar);
    GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
    GFX_puts(gfx, "年");
    GFX_setFont(gfx, u8g2_font_helvB18_tn);
    GFX_setTextColor(gfx, GFX_RED, GFX_WHITE);
    calendar_420_number(gfx, tm->tm_mon + 1U);
    GFX_setFont(gfx, u8g2_font_wqy12_t_lunar);
    GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
    GFX_puts(gfx, "月");

    int16_t lunar_x = gfx->tx;
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    if (lunar->Year) {
        GFX_setCursor(gfx, lunar_x, 28);
        if (lunar->IsLeap) GFX_puts(gfx, " ");
        GFX_puts(gfx, LUNAR_LeapName(lunar->IsLeap));
        GFX_puts(gfx, LUNAR_MonthName(lunar->Month));
        GFX_puts(gfx, LUNAR_DateName(lunar->Date));
        GFX_setTextColor(gfx, GFX_RED, GFX_WHITE);
        GFX_puts(gfx, " [");
        calendar_420_number(gfx, GetWeekOfYear(tm->tm_year, tm->tm_mon, tm->tm_mday, tm->tm_wday));
        GFX_puts(gfx, "周]");

        GFX_setCursor(gfx, lunar_x, 14);
        GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
        GFX_puts(gfx, " ");
        GFX_puts(gfx, LUNAR_StemName(LUNAR_GetStem(lunar)));
        GFX_puts(gfx, LUNAR_BranchName(LUNAR_GetBranch(lunar)));
        GFX_puts(gfx, "年");
        GFX_setTextColor(gfx, GFX_RED, GFX_WHITE);
        GFX_puts(gfx, " [");
        GFX_puts(gfx, LUNAR_ZodiacName(LUNAR_GetZodiac(lunar)));
        GFX_puts(gfx, "]");
    }

    char voltage[8];
    unsigned tenths = (data->voltage_mv + 50U) / 100U;
    size_t used = gui_format_int(voltage, sizeof(voltage), tenths / 10U, 1U);
    voltage[used++] = '.';
    voltage[used++] = '0' + tenths % 10U;
    voltage[used++] = 'V';
    voltage[used] = '\0';
    GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
    GFX_setCursor(gfx, 390 - GFX_getUTF8Width(gfx, voltage), 15);
    GFX_puts(gfx, voltage);
    GFX_setCursor(gfx, 390 - GFX_getUTF8Width(gfx, data->ssid), 28);
    GFX_puts(gfx, data->ssid);
}

static void DrawCalendar420(Adafruit_GFX *gfx, const tm_t *tm, const struct Lunar_Date *lunar,
                            const gui_data_t *data)
{
    static const ui_component_t weekdays = {
        .x = 10, .y = 32, .w = 380, .h = 24,
        .font_primary = GUI_FONT_WQY9, .foreground = 1,
    };
    static const int16_t week_style[UI_WEEK_PARAMS] = {
        [UI_WEEK_BASELINE_SHIFT] = 1, [UI_WEEK_WEEKEND_BG] = 2,
    };
    static const ui_component_t grid = {
        .x = 10, .y = 64, .w = 380, .h = 226,
        .font_primary = GUI_FONT_HELVB14, .font_secondary = GUI_FONT_WQY9,
        .font_tertiary = GUI_FONT_WQY9, .background = 1, .accent = 2,
    };
    static const int16_t grid_style[UI_GRID_PARAMS] = {
        [UI_GRID_DATE_HALF] = 10, [UI_GRID_CELL_Y] = 3,
        [UI_GRID_TODAY_RADIUS] = 20, [UI_GRID_TODAY_Y] = -3,
        [UI_GRID_LABEL_GAP] = 3, [UI_GRID_GRID_DOT] = 1, [UI_GRID_GRID_GAP] = 5,
        [UI_GRID_TODAY_TEXT] = 1, [UI_GRID_WEEKEND_COLOR] = 2, [UI_GRID_FESTIVAL_COLOR] = 2,
        [UI_GRID_CORNER_PAD] = 4, [UI_GRID_HOLIDAY_RADIUS] = 8, [UI_GRID_HOLIDAY_PAD] = 4,
        [UI_GRID_HOLIDAY_TEXT_X] = 22, [UI_GRID_HOLIDAY_TEXT_Y] = 3,
        [UI_GRID_HOLIDAY_CIRCLE_X] = 27, [UI_GRID_HOLIDAY_CIRCLE_Y] = -2,
        [UI_GRID_HOLIDAY_BASELINE] = -2, [UI_GRID_REST_COLOR] = 2,
        [UI_GRID_DOT_PAD] = 8, [UI_GRID_DOT_Y] = 7, [UI_GRID_DOT_RADIUS] = 3, [UI_GRID_DOT_BORDER] = 1,
        [UI_GRID_ANNOTATION_SMALL_FONT] = GUI_FONT_WQY9,
        [UI_GRID_ANNOTATION_LARGE_FONT] = GUI_FONT_WQY9,
    };
    if (gui_page_hits(gfx, 32, 56)) DrawWeekHeader(gfx, &weekdays, data, week_style);
    if (lite_time_has_date()) {
        if (gui_page_hits(gfx, 0, 32)) DrawCalendar420Header(gfx, tm, lunar, data);
        if (gui_page_hits(gfx, 60, 294)) DrawMonthGrid(gfx, tm, data, &grid, grid_style);
    }
}
#endif

#if EPD_IS_LITE
static void DrawLiteSyncTip(Adafruit_GFX *gfx)
{
    static const char title[] = "SYNC TIME!";
    static const char url[] = BUILTIN_CALENDAR_SYNC_URL;
    const int16_t width = 260, height = 40;
    const int16_t y = (gfx->_height - height) / 2;
    const int16_t x = (gfx->_width - width) / 2;
    if (!gui_page_hits(gfx, y, y + height)) return;

    gfx->clip_enabled = false;
    GFX_fillRect(gfx, x, y, width, height, GFX_WHITE);
    GFX_drawRect(gfx, x, y, width, height, GFX_BLACK);
    GFX_setFont(gfx, u8g2_font_wqy9_t_lunar);
    GFX_setFontMode(gfx, 1);
    GFX_setTextColor(gfx, GFX_RED, GFX_WHITE);
    GFX_drawUTF8(gfx, (gfx->_width - GFX_getUTF8Width(gfx, title)) / 2, y + 15, title);
    GFX_setTextColor(gfx, GFX_BLACK, GFX_WHITE);
    GFX_drawUTF8(gfx, (gfx->_width - GFX_getUTF8Width(gfx, url)) / 2, y + 33, url);
}
#endif

static void DrawResourceScene(Adafruit_GFX *gfx, const tm_t *tm, const struct Lunar_Date *lunar,
                              const gui_data_t *data) {
#if EPD_FEATURE_LITE_TODO
    if (data->mode == MODE_TODO) {
        const bool synced = lite_time_valid();
        lite_personal_draw_todo(gfx, data->timestamp, synced);
        if (!synced) DrawLiteSyncTip(gfx);
        return;
    }
#endif
#if defined(EPD_PROFILE_SSD1619_420)
    if (data->mode == MODE_CALENDAR) {
        DrawCalendar420(gfx, tm, lunar, data);
        if (!lite_time_valid()) DrawLiteSyncTip(gfx);
    }
#else
#if EPD_IS_LITE
    if (data->mode != MODE_CALENDAR) return;
    const bool has_date = lite_time_has_date(), synced = lite_time_valid();
#else
    if (data->mode < 1 || data->mode > 5)
        return;
    const bool todo_mode = data->mode == MODE_TODO || data->mode == MODE_TODO_CALENDAR;
    const bool sync_tip = todo_mode ? data->todo_time_pending : tm->tm_year + YEAR0 == 2025 && tm->tm_mon == 0;
#endif
    for (uint8_t i = 0; i < ui_resources_count(); i++) {
        const ui_component_t *c = ui_resource_at(i);
        int16_t style[UI_MAX_PARAMS];
#if EPD_IS_LITE
        /* Only the weekday labels can be drawn before the first valid date. */
        if ((!has_date && c->kind != UI_KIND_WEEK) ||
            (c->flags & UI_FLAG_HIDDEN) || !gui_page_hits(gfx, c->y, c->y + c->h))
            continue;
#else
        if (!(c->modes & (1U << (data->mode - 1U))) || (c->flags & UI_FLAG_HIDDEN) ||
            ((c->flags & UI_FLAG_SYNC_ONLY) && !sync_tip) ||
            (data->todo_time_pending && c->uses_calendar) ||
            !gui_page_hits(gfx, c->y, c->y + c->h))
            continue;
        if (c->flags & (UI_FLAG_JIEQI_AHEAD | UI_FLAG_JIEQI_TODAY)) {
            uint8_t jq_days = 0;
            GetJieQiStr(tm->tm_year + YEAR0, tm->tm_mon + 1, tm->tm_mday, &jq_days);
            if (((c->flags & UI_FLAG_JIEQI_AHEAD) && !jq_days) ||
                ((c->flags & UI_FLAG_JIEQI_TODAY) && jq_days))
                continue;
        }
#endif
        if (!ui_resource_params(c, style)) {
            s_render_valid = false;
            return;
        }
        gfx->clip_enabled = true;
        gfx->clip_left = c->x;
        gfx->clip_right = c->x + c->w;
        gfx->clip_top = c->y;
        gfx->clip_bottom = c->y + c->h;
        switch (c->kind) {
        case UI_KIND_TEXT:
            DrawResourceText(gfx, c, tm, lunar, data, style);
            break;
#if !EPD_IS_LITE
        case UI_KIND_LINE:
            GFX_fillRoundRect(gfx, c->x, c->y, c->w, c->h, style[UI_RECT_RADIUS],
                              ui_color(c->foreground));
            for (int n = 0; n < style[UI_RECT_BORDER]; n++)
                GFX_drawRoundRect(gfx, c->x + n, c->y + n, c->w - 2 * n, c->h - 2 * n,
                                  style[UI_RECT_RADIUS], ui_color(c->accent));
            break;
#endif
        case UI_KIND_WEEK:
            DrawWeekHeader(gfx, c, data, style);
            break;
        case UI_KIND_GRID:
            DrawMonthGrid(gfx, tm, data, c, style);
            break;
        #if EPD_FEATURE_CLOCK_MODES
        case UI_KIND_CLOCK:
            DrawClockFace(gfx, tm, c, style, false);
            break;
        #endif
#if EPD_FEATURE_TODO
        case UI_KIND_TODO:
            DrawTodo(gfx, data, c, style);
            break;
#endif
        default:
            break;
        }
        gfx->clip_enabled = false;
    }
#if EPD_IS_LITE
    if (!synced) DrawLiteSyncTip(gfx);
#elif EPD_FEATURE_TODO
    if (data->todo_time_pending && gui_page_hits(gfx, gfx->_height - 22, gfx->_height - 5)) {
        gui_set_font(gfx, GUI_FONT_WQY9);
        GFX_setTextColor(gfx, GFX_RED, GFX_WHITE);
        GFX_setCursor(gfx, gfx->_width / 2 - 35, gfx->_height - 8);
        GFX_puts(gfx, "SYNC TIME!");
    }
#endif
#endif
}
