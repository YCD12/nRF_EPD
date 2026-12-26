#ifndef CLOCK_CALIBRATION_H
#define CLOCK_CALIBRATION_H
#include <stdint.h>
#include <stdbool.h>

/* RC 时钟补偿（ppm）：7 天慢约 180 秒，对应 -298；负值补快，正值减慢，0 不补偿。 */
#define APP_CLOCK_CALIBRATION_PPM (-298)

#if APP_CLOCK_CALIBRATION_PPM < -2000 || APP_CLOCK_CALIBRATION_PPM > 2000
#error "APP_CLOCK_CALIBRATION_PPM must be between -2000 and 2000"
#endif

static inline bool clock_ppm_valid(int16_t ppm) { return ppm >= -2000 && ppm <= 2000; }
static inline uint8_t clock_trim_reply(uint8_t *reply, int16_t ppm) {
    reply[5] = (uint8_t)ppm;
    reply[6] = (uint8_t)((uint16_t)ppm >> 8);
    reply[7] = (uint8_t)APP_CLOCK_CALIBRATION_PPM;
    reply[8] = (uint8_t)((uint16_t)APP_CLOCK_CALIBRATION_PPM >> 8);
    return 9U;
}
void app_clock_apply_ppm(int16_t ppm);
#endif
