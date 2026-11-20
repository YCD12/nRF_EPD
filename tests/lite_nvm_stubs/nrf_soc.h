#ifndef LITE_TEST_NRF_SOC_H
#define LITE_TEST_NRF_SOC_H
#include <stdint.h>
#define NRF_EVT_FLASH_OPERATION_SUCCESS 1U
#define NRF_EVT_FLASH_OPERATION_ERROR 2U
uint32_t sd_flash_write(uint32_t *destination,const uint32_t *source,uint32_t words);
uint32_t sd_flash_page_erase(uint32_t page);
#endif
