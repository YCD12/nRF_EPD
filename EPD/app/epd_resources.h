#ifndef EPD_RESOURCES_H
#define EPD_RESOURCES_H

#include "resource_store.h"

/* Display resource lifecycle, main context only. No BLE or clock ownership. */
void epd_resources_invalidate(void);
void epd_resources_invalidate_partitions(uint16_t changed);
rs_result_t epd_resources_apply(void);
rs_result_t epd_resources_reload(void);
bool epd_resources_ready(void);
/* Full startup retries run before touching the panel. The timer queries RAM. */
rs_result_t epd_resources_defer_retry(void);
bool epd_resources_load_pending(void);
bool epd_resources_prepare_display(bool todo_mode);

#endif
