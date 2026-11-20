#ifndef LITE_NVM_H
#define LITE_NVM_H
#include "lite_store.h"
void lite_nvm_init(void);
void lite_nvm_process(void);
/* SDK BUSY admission retries fail after 10 s; accepted operations retain their
 * source/owner until the real SOC completion, with no artificial I/O timeout. */
bool lite_nvm_submit(uint8_t type, const void *data, uint16_t length);
bool lite_nvm_take(uint8_t type, bool *ok, uint32_t *revision, uint32_t *crc);
/* Includes a completed result until its owner consumes it, and upload leases. */
bool lite_nvm_busy(void);
#endif
