#include "EPD_driver.h"
#include "main.h"

enum {
    SSD_SLEEP = 0x10,
    SSD_ENTRY = 0x11,
    SSD_RESET = 0x12,
    SSD_TEMP_SELECT = 0x18,
    SSD_TEMP_READ = 0x1b,
    SSD_ACTIVATE = 0x20,
    SSD_DISPLAY_CTRL = 0x21,
    SSD_UPDATE_CTRL = 0x22,
    SSD_BLACK = 0x24,
    SSD_RED = 0x26,
    SSD_BORDER = 0x3c,
    SSD_RAM_X = 0x44,
    SSD_RAM_Y = 0x45,
    SSD_CURSOR_X = 0x4e,
    SSD_CURSOR_Y = 0x4f,
};

static bool wait_ready(uint16_t timeout)
{
    if (EPD_WaitBusy(HIGH, timeout)) return true;
    EPD_PanelBusyErrorSet();
    return false;
}

static void activate(uint8_t sequence)
{
    EPD_WriteRegister(SSD_UPDATE_CTRL, sequence);
    EPD_WriteCmd(SSD_ACTIVATE);
}

static void set_cursor(uint16_t x, uint16_t y)
{
    EPD_WriteRegister(SSD_CURSOR_X, x / 8U);
    EPD_Write(SSD_CURSOR_Y, y & 0xffU, y >> 8);
}

static void set_window(uint16_t x, uint16_t y, uint16_t width, uint16_t height)
{
    uint16_t last_y = y + height - 1U;
    EPD_Write(SSD_RAM_X, x / 8U, (x + width - 1U) / 8U);
    EPD_Write(SSD_RAM_Y, y & 0xffU, y >> 8, last_y & 0xffU, last_y >> 8);
    set_cursor(x, y);
}

static void init(const epd_model_t *epd)
{
    EPD_Reset(HIGH, 10U);
    if (!wait_ready(200U)) return;
    EPD_WriteCmd(SSD_RESET);
    if (!wait_ready(200U)) return;
    EPD_WriteRegister(SSD_BORDER, 0x01);
    EPD_WriteRegister(SSD_TEMP_SELECT, 0x80);
    EPD_WriteRegister(SSD_ENTRY, 0x03);
    set_window(0, 0, epd->width, epd->height);
}

static int8_t read_temperature(const epd_model_t *epd)
{
    (void)epd;
    activate(0xb1);
    if (!wait_ready(500U)) return 0;
    EPD_WriteCmd(SSD_TEMP_READ);
    return (int8_t)EPD_ReadByte();
}

static void refresh(const epd_model_t *epd)
{
    /* BWR inverts red RAM. BW bypasses red RAM for the full refresh. */
    EPD_Write(SSD_DISPLAY_CTRL, epd->color == EPD_COLOR_BW ? 0x40 : 0x80, 0x00);
    activate(0xf7);
    if (!wait_ready(30000U)) return;
    set_window(0, 0, epd->width, epd->height);
    activate(0x83);
    (void)wait_ready(1000U);
}

static void write_plane(uint8_t command, uint8_t *data, uint16_t bytes_per_row, uint16_t rows)
{
    if (!data) {
        EPD_FillRAM(command, 0xffU, (uint32_t)bytes_per_row * rows);
        return;
    }
    EPD_WriteCmd(command);
    for (uint16_t row = 0; row < rows && !EPD_BusyAbortRequested(); ++row) {
        EPD_WriteData(data + (uint32_t)row * bytes_per_row, (uint8_t)bytes_per_row);
        if ((row & 15U) == 0U) app_feed_wdt();
    }
}

static void write_image(const epd_model_t *epd, uint8_t *black, uint8_t *red,
                        uint16_t x, uint16_t y, uint16_t width, uint16_t height)
{
    if (!width || !height || (x & 7U) || (width & 7U) ||
        x + width > epd->width || y + height > epd->height || EPD_BusyAbortRequested()) return;
    set_window(x, y, width, height);
    write_plane(SSD_BLACK, black, width / 8U, height);
    if (epd->color == EPD_COLOR_BW || EPD_BusyAbortRequested()) return;
    set_cursor(x, y);
    write_plane(SSD_RED, red, width / 8U, height);
}

static void clear(const epd_model_t *epd, bool update)
{
    write_image(epd, NULL, NULL, 0, 0, epd->width, epd->height);
    if (update && !EPD_BusyAbortRequested()) refresh(epd);
}

static void write_ram(const epd_model_t *epd, uint8_t cfg, uint8_t *data, uint8_t len)
{
    bool black = (cfg & 0x0fU) == 0x0fU;
    if (!black && epd->color == EPD_COLOR_BW) return;
    if ((cfg >> 4) == 0U) {
        set_window(0, 0, epd->width, epd->height);
        EPD_WriteCmd(black ? SSD_BLACK : SSD_RED);
    }
    EPD_WriteData(data, len);
}

static void sleep(const epd_model_t *epd)
{
    (void)epd;
    EPD_WriteRegister(SSD_SLEEP, 0x01);
    delay(100);
}

static void clear_busy_error(const epd_model_t *epd) {
    (void)epd;
    EPD_PanelBusyErrorClear();
}
static bool busy_error(const epd_model_t *epd) {
    (void)epd;
    return EPD_PanelBusyError();
}
static const epd_driver_t ssd1619 = {
    .clear_busy_error = clear_busy_error,
    .busy_error = busy_error,
    .ic = EPD_DRIVER_IC_SSD1619,
    .init = init,
    .clear = clear,
    .write_image = write_image,
    .write_ram = write_ram,
    .refresh = refresh,
    .sleep = sleep,
    .read_temp = read_temperature,
};

const epd_model_t epd_ssd1619_420_bwr = {EPD_SSD1619_420_BWR, EPD_COLOR_BWR, &ssd1619, 400, 300};
const epd_model_t epd_ssd1619_420_bw = {EPD_SSD1619_420_BW, EPD_COLOR_BW, &ssd1619, 400, 300};
