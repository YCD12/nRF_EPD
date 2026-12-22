/* Profile/capability identity contract tests (host).
 * Compile twice: -DEPD_PROFILE_FULL=1 and -DEPD_PROFILE_LITE=1.
 */
#include <assert.h>
#include <stdio.h>

#include "epd_features.h"
#include "epd_ext_protocol.h"

int main(void)
{
    /* Version characteristic identity is shared by both profiles. */
    assert(EPD_VERSION_CHAR_LEN == 10U && EPD_CAP_EXT_RGB_LED == 1U);
    assert(EPD_FIRMWARE_REVISION > 0 && EPD_FIRMWARE_REVISION <= UINT16_MAX);
    assert(EPD_FW_PROTO_GEN == 1U);
    assert((EPD_CAPABILITY_BITS >> EPD_CAP_PRODUCT_SHIFT) == (EPD_IS_LITE ? 1U : 0U));
    assert(EPD_FEATURE_ON_DEMAND_WAKEUP == 0);
    assert((EPD_CAP_PRODUCT_WAKEUP >> EPD_CAP_PRODUCT_SHIFT) == 3U);

    /* Extended protocol constants are frozen in P0. */
    assert(EPD_CMD_EXT == 0x27U);
    assert(EPD_RSP_EXT == 0xADU);
    assert(EPD_RSP_TIME_STATUS == 0xACU);
    assert(EPD_CMD_LITE_DATA == 0x25U);
    assert(EPD_EXT_HEADER_LEN == 5U);
    assert(EPD_TIME_STATUS_LEN == 20U);
    assert(EPD_HOLIDAY_HEADER_LEN == 16U);
    assert(EPD_HOLIDAY_MAX_BYTES == 748U);
    assert(EPD_HOLIDAY_HEADER_LEN + EPD_HOLIDAY_MAX_COUNT * 2U <= EPD_HOLIDAY_MAX_BYTES);

#if EPD_IS_LITE
    assert(EPD_FEATURE_CALENDAR == 1);
    assert(EPD_FEATURE_IMAGE == 1);
    assert(EPD_FEATURE_DFU == 1);
    assert(EPD_FEATURE_CLOCK_MODES == 0);
    assert(EPD_FEATURE_TODO == 0);
    assert(EPD_FEATURE_ANNOTATIONS == 0);
    assert(EPD_FEATURE_EXTERNAL_RESOURCES == 0);
    assert(EPD_FEATURE_PARTIAL_REFRESH == 0);
    assert(EPD_FEATURE_EXTERNAL_FLASH == 0);
    assert(EPD_FEATURE_INTERNAL_STORAGE == 1);
    assert(EPD_FEATURE_HOLIDAY_TABLE == 1);
    assert(EPD_FEATURE_BROADCAST_CONFIG == 1);
    assert(EPD_FEATURE_TIME_STATUS == 1);
    assert(EPD_FEATURE_IDLE_DISCONNECT == 1);
    assert(EPD_TARGET_CAPABILITY_BITS == 0x7F13U);
    assert(EPD_CAPABILITY_BITS == 0x7E13U);
    assert((EPD_CAPABILITY_BITS & EPD_CAP_INTERNAL_STORAGE) == 0U);
    assert((EPD_CAPABILITY_BITS & EPD_CAP_HOLIDAY_TABLE) != 0U);
#else
    assert(EPD_FEATURE_CALENDAR == 1);
    assert(EPD_FEATURE_IMAGE == 1);
    assert(EPD_FEATURE_DFU == 1);
    assert(EPD_FEATURE_CLOCK_MODES == 1);
    assert(EPD_FEATURE_TODO == 1);
    assert(EPD_FEATURE_ANNOTATIONS == 1);
    assert(EPD_FEATURE_EXTERNAL_RESOURCES == 1);
    assert(EPD_FEATURE_PARTIAL_REFRESH == 1);
    assert(EPD_FEATURE_EXTERNAL_FLASH == 1);
    assert(EPD_FEATURE_INTERNAL_STORAGE == 0);
    assert(EPD_FEATURE_HOLIDAY_TABLE == 0);
    assert(EPD_FEATURE_BROADCAST_CONFIG == 1);
    assert(EPD_FEATURE_TIME_STATUS == 0);
    assert(EPD_FEATURE_IDLE_DISCONNECT == 1);
    assert(EPD_CAPABILITY_BITS == 0x34FFU);
#endif

    printf("PASS: %s profile capabilities=0x%04X (LO=0x%02X HI=0x%02X)\n",
           EPD_PROFILE_NAME, (unsigned)EPD_CAPABILITY_BITS,
           (unsigned)EPD_CAPABILITY_LO, (unsigned)EPD_CAPABILITY_HI);
    return 0;
}
