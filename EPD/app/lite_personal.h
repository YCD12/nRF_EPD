#ifndef LITE_PERSONAL_H
#define LITE_PERSONAL_H
#include "Adafruit_GFX.h"
#include "lite_store.h"

#define LITE_ANNOTATION_GLYPH_SIDE 16U
#define LITE_ANNOTATION_GLYPH_ASCENT 13U

bool lite_personal_valid(uint8_t type, const uint8_t *bytes, uint16_t length);
const uint8_t *lite_personal_data(uint8_t type, uint16_t *length);
int16_t lite_annotation_text(Adafruit_GFX *gfx, const char *text, int16_t x,
                             int16_t baseline, int16_t width, uint16_t color);
/* Main context. Three bits per saved record encode the currently visible phases. */
uint32_t lite_personal_todo_selection(uint32_t now, bool time_valid);
void lite_personal_draw_todo(Adafruit_GFX *gfx, uint32_t now, bool time_valid);
#endif
