#ifndef LITE_HOLIDAY_H
#define LITE_HOLIDAY_H
#include <stdbool.h>
#include <stdint.h>
/* HOL1: magic[4], schema:u8=1, reserved:u8=0, year:u16, count:u16,
 * length:u16, entries_crc32:u32; sorted entries:u16=(work<<9)|day_of_year.
 * Day is 1-based, bits 10..15 must be zero. One committed override year. */
bool lite_holiday_validate(const uint8_t *data, uint16_t length);
/* -1: no override for this year; 0: override excludes date; 1: found. */
int lite_holiday_lookup(uint16_t year, uint8_t month, uint8_t day, bool *work);
/* Main context only; response <=20 B, 0 means asynchronous COMMIT pending. */
uint8_t lite_holiday_command(const uint8_t *frame, uint16_t length, uint32_t now, uint8_t *reply);
uint8_t lite_holiday_process(uint32_t now, uint8_t *reply, bool *changed);
void lite_holiday_cancel(void);
#endif
