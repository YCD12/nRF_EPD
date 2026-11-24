#ifndef LITE_PERSONAL_H
#define LITE_PERSONAL_H
#include "Adafruit_GFX.h"
#include "lite_store.h"

bool lite_personal_valid(uint8_t type, const uint8_t *bytes, uint16_t length);
const uint8_t *lite_personal_data(uint8_t type, uint16_t *length);
int16_t lite_personal_text(Adafruit_GFX *gfx, uint8_t type, const char *text,
                           int16_t x, int16_t baseline, int16_t width, uint16_t color);
void lite_personal_draw_todo(Adafruit_GFX *gfx);
#endif
