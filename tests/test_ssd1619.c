#include <assert.h>
#include <stdio.h>

#include "EPD_driver.h"
#include "epd_board.h"

static uint8_t last_command, display_control;
static uint32_t black_bytes, red_bytes;

void EPD_DelayMs(uint32_t ms) { nrf_delay_ms(ms); }

void EPD_WriteCmd(uint8_t cmd) { last_command = cmd; }
void EPD_WriteData(uint8_t *data, uint8_t len)
{
    if (last_command == 0x21U) display_control = data[0];
    if (last_command == 0x24U) black_bytes += len;
    if (last_command == 0x26U) red_bytes += len;
}
void EPD_FillRAM(uint8_t cmd, uint8_t value, uint32_t len)
{
    assert(value == 0xFFU);
    if (cmd == 0x24U) black_bytes += len;
    if (cmd == 0x26U) red_bytes += len;
}
void EPD_Reset(uint32_t value, uint16_t duration)
{
    assert(value == HIGH && duration == 10U);
}
static bool busy_error;
static unsigned fail_wait;
bool EPD_WaitBusy(uint32_t value, uint16_t timeout)
{
    assert(value == HIGH && timeout);
    return !fail_wait || --fail_wait != 0U;
}
bool EPD_BusyAbortRequested(void) { return false; }
void EPD_PanelBusyErrorSet(void) { busy_error = true; }
bool EPD_PanelBusyError(void) { return busy_error; }
void EPD_PanelBusyErrorClear(void) { busy_error = false; }
uint8_t EPD_ReadByte(void) { return 23U; }
void app_feed_wdt(void) {}

int main(void)
{
    const epd_model_t *panel = epd_init(EPD_BOARD_DEFAULT_MODEL);
#if defined(EPD_PROFILE_SSD1619_420_BW)
    const bool mono = true;
#else
    const bool mono = false;
#endif
    assert(panel->id == (mono ? 0x04 : 0x02));
    assert(panel->color == (mono ? EPD_COLOR_BW : EPD_COLOR_BWR));
    assert(panel->width == 400 && panel->height == 300);
    assert(epd_model_supported(panel->id));
    assert(!epd_model_supported(mono ? 0x02 : 0x04));
    assert(epd_get_model(0xFF) == panel);
    assert(panel->drv->read_temp(panel) == 23);

    /* Exercise the actual dispatch table used by the service, including
     * the second wait during reset and the power-off wait after refresh. */
    for (unsigned i = 1; i <= 2; i++) {
        fail_wait = i;
        assert(epd_init(panel->id) == panel && epd_panel_busy_error(panel));
        epd_panel_clear_busy_error(panel);
        assert(!busy_error);
        fail_wait = i;
        panel->drv->refresh(panel);
        assert(epd_panel_busy_error(panel));
        epd_panel_clear_busy_error(panel);
        assert(!busy_error);
    }
    fail_wait = 1;
    assert(panel->drv->read_temp(panel) == 0 && epd_panel_busy_error(panel));
    epd_panel_clear_busy_error(panel);
    panel->drv->init(panel);
    assert(panel->drv->read_temp(panel) == 23 && !epd_panel_busy_error(panel));

    uint8_t black[] = {0xAA, 0xBB}, red[] = {0xCC, 0xDD};
    panel->drv->write_image(panel, black, red, 8, 6, 8, 2);
    assert(black_bytes == 2U && red_bytes == (mono ? 0U : 2U));

    panel->drv->write_ram(panel, 0x0F, black, 1);
    panel->drv->write_ram(panel, 0xFF, black + 1, 1);
    panel->drv->write_ram(panel, 0x00, red, 1);
    panel->drv->write_ram(panel, 0xF0, red + 1, 1);
    assert(black_bytes == 4U && red_bytes == (mono ? 0U : 4U));

    panel->drv->clear(panel, true);
    assert(black_bytes == 15004U && red_bytes == (mono ? 0U : 15004U));
    assert(display_control == (mono ? 0x40U : 0x80U));
    puts(mono ? "PASS: SSD1619 4.2 BW" : "PASS: SSD1619 4.2 BWR");
}
