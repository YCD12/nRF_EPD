/* Included once by the selected UI resource backend. Validation and the
 * renderer must use identical segment and colon dimensions. */
void ui_clock_part(const ui_clock_layout_t *layout, const int16_t *s,
                   int scale, unsigned part, ui_clock_part_t *p)
{
    if (part < 7U) {
        const int16_t *a = s + UI_CLOCK_SEGMENT_0_X_SCALE + 5U * part;
        p->x = layout->x + a[0] * scale + a[1];
        p->y = layout->y + a[2] * scale + a[3];
        p->w = (a[4] ? s[UI_CLOCK_HORIZONTAL_LENGTH] + 2 : 2) * scale;
        p->h = (a[4] ? 2 : s[UI_CLOCK_VERTICAL_LENGTH] + 2) * scale;
    } else {
        unsigned i = 2U * (part - 7U);
        p->x = layout->x + layout->block + s[UI_CLOCK_HOUR_GAP] * scale;
        p->y = layout->y + s[UI_CLOCK_COLON_TOP + i] * scale / 2 + s[UI_CLOCK_COLON_TOP_BIAS + i];
        p->w = s[UI_CLOCK_COLON_WIDTH] * scale;
        p->h = s[UI_CLOCK_COLON_HEIGHT] * scale;
    }
}
