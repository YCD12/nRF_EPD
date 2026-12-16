#ifndef ADV_SCHEDULE_H
#define ADV_SCHEDULE_H
#include <stdint.h>
#include <stdbool.h>

/* Keep the five-byte Lite log slot and existing interval offsets. Legacy
 * modes use schema=1, flags=0. Extended mode 10xxxxxx packs the upper
 * six bits of two 11-bit local minutes, with the low word in bytes 3..4. */
#define ADV_OFF 2U
#define ADV_DAILY 0x800000UL

static inline bool adv_policy_valid(uint32_t policy)
{
    if (policy <= ADV_OFF) return true;
    uint32_t start = (policy >> 11) & 2047U, end = policy & 2047U;
    return (policy >> 22) == 2U && start < 1440U && end < 1440U && start != end;
}

static inline uint32_t adv_policy_decode(const uint8_t *p)
{
    if (p[0] < 128U)
        return p[3] == 1U && !p[4] ? p[0] : UINT32_MAX;
    return ((uint32_t)p[0] << 16) | ((uint32_t)p[4] << 8) | p[3];
}

static inline bool adv_policy_open(uint32_t policy, uint32_t local_seconds)
{
    if (policy < ADV_DAILY) return policy != ADV_OFF;
    uint32_t minute = local_seconds / 60U % 1440U;
    uint32_t start = (policy >> 11) & 2047U, end = policy & 2047U;
    return start < end ? minute >= start && minute < end :
                         minute >= start || minute < end;
}
#endif
