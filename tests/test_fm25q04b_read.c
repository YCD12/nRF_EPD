#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "fm25q04b.h"
#include "nrfx_spim.h"
#include <stdbool.h>

static unsigned reads, programs, feeds, busy_reads;
static uint32_t waited;
static bool enabled, stuck;
static bool deny_wel, protected_sr2 = true;
static unsigned status_writes, disables, erases;
static uint8_t fail_command;
static uint8_t programmed[1024];
void app_feed_wdt(void) { feeds++; }
void test_delay_us(uint32_t n) { waited += n; }
ret_code_t nrfx_spim_init(const nrfx_spim_t* spi, const nrfx_spim_config_t* config, void* fn, void* ctx)
{
    (void)spi; (void)fn; (void)ctx;
    assert(config->orc == 0xFFU);
    assert(*spi == 1 && config->frequency == NRF_SPIM_FREQ_8M);
    return NRF_SUCCESS;
}
void nrfx_spim_uninit(const nrfx_spim_t* spi) { (void)spi; }
ret_code_t nrfx_spim_xfer(const nrfx_spim_t* spi, const nrfx_spim_xfer_desc_t* x, uint32_t flags)
{
    (void)spi; assert(flags == 0);
    const uint8_t *tx = x->p_tx_buffer;
    uint8_t *rx = x->p_rx_buffer;
    size_t tx_len = x->tx_length, rx_len = x->rx_length;
    if (rx_len) memset(rx, 0, rx_len);
    if (tx[0] == 3U) {
        assert(tx_len == 4U && rx_len >= 5U);
        uint32_t address = ((uint32_t)tx[1] << 16) | ((uint32_t)tx[2] << 8) | tx[3];
        for (unsigned i = 4U; i < rx_len; i++) rx[i] = (uint8_t)(address + i - 4U);
        reads++;
    }
    if (tx[0] == fail_command) return NRF_ERROR_INTERNAL;
    if (tx[0] == 6U) enabled = !deny_wel;
    if (tx[0] == 4U) { disables++; enabled = false; }
    if (tx[0] == 0x35U) {
        assert(tx_len == 2 && rx_len == 2 && tx[1] == 0xFF);
        rx[1] = protected_sr2 ? 0x40 : 0;
    }
    if (tx[0] == 1U || tx[0] == 0x31U) {
        assert(enabled && tx_len == 2 && tx[1] == 0 && !rx_len);
        assert(tx[0] == (status_writes ? 0x31U : 1U));
        if (tx[0] == 0x31U) protected_sr2 = false;
        status_writes++;
        enabled = false;
    }
    if (tx[0] == 0x20U) {
        assert(enabled && tx_len == 4 && !rx_len);
        assert(tx[1] == 1 && tx[2] == 0x20 && tx[3] == 0);
        erases++;
        enabled = false;
    }
    if (tx[0] == 5U) {
        rx[1] = enabled ? 2U : 0U;
        if (stuck || busy_reads) { rx[1] |= 1U; if (busy_reads) busy_reads--; }
    }
    if (tx[0] == 2U) {
        uint32_t address = ((uint32_t)tx[1] << 16) | ((uint32_t)tx[2] << 8) | tx[3];
        assert(enabled && tx_len > 4 && tx_len <= 260 && (address % 256) + tx_len - 4 <= 256);
        assert(address + tx_len - 4 <= sizeof(programmed));
        memcpy(programmed + address, tx + 4, tx_len - 4);
        programs++; enabled = false; busy_reads = 2;
    }
    return NRF_SUCCESS;
}
int main(void)
{
    fail_command = 1U;
    assert(fm25q04b_init() == NRF_ERROR_INTERNAL);
    assert(disables == 1 && !enabled && status_writes == 0);
    fail_command = 0;
    assert(fm25q04b_init() == NRF_SUCCESS);
    assert(status_writes == 2 && !protected_sr2 && !enabled);
    uint8_t bytes[520];
    assert(fm25q04b_read(0x12F8U, bytes, sizeof(bytes)) == NRF_SUCCESS);
    assert(reads == 3U); /* 256 + 256 + 8, including page/address crossings */
    for (unsigned i = 0U; i < sizeof(bytes); i++) assert(bytes[i] == (uint8_t)(0x12F8U + i));
    assert(fm25q04b_read(FM25Q04B_SIZE_BYTES - 2U, bytes, 3U) == NRF_ERROR_INVALID_ADDR);
    assert(fm25q04b_read(FM25Q04B_SIZE_BYTES, NULL, 0U) == NRF_SUCCESS);
    fm25q04b_region_t region = {FM25Q04B_SIZE_BYTES - 2U, UINT32_MAX};
    assert(fm25q04b_read_region(&region, 1U, bytes, 2U) == NRF_ERROR_INVALID_ADDR);
    assert(fm25q04b_read_region(&region, UINT32_MAX - 1U, bytes, 1U) == NRF_ERROR_INVALID_ADDR);
    assert(fm25q04b_read_region(&region, 2U, NULL, 0U) == NRF_SUCCESS);
    assert(reads == 3U);
    assert(fm25q04b_read_region(&region, 1U, bytes, 1U) == NRF_SUCCESS);
    assert(reads == 4U && bytes[0] == 0xFFU);
    waited = 0;
    assert(fm25q04b_write(0, bytes, 256) == NRF_SUCCESS);
    assert(programs == 1 && !memcmp(programmed, bytes, 256));
    assert(waited == 150); /* 50 + 100 us rather than two 1 ms polls. */
    assert(fm25q04b_write(250, bytes, sizeof(bytes)) == NRF_SUCCESS);
    assert(programs == 5 && !memcmp(programmed + 250, bytes, sizeof(bytes)));
    deny_wel = true;
    assert(fm25q04b_write(0, bytes, 1) == NRF_ERROR_INTERNAL);
    assert(fm25q04b_erase_sector(0x12345) == NRF_ERROR_INTERNAL);
    assert(programs == 5 && erases == 0);
    deny_wel = false;
    fail_command = 2;
    assert(fm25q04b_write(0, bytes, 1) == NRF_ERROR_INTERNAL);
    assert(disables == 2 && !enabled);
    fail_command = 0x20;
    assert(fm25q04b_erase_sector(0x12345) == NRF_ERROR_INTERNAL);
    assert(disables == 3 && !enabled);
    fail_command = 0;
    assert(fm25q04b_erase_sector(0x12345) == NRF_SUCCESS && erases == 1);
    waited = feeds = 0; stuck = true;
    assert(fm25q04b_write(0, bytes, 1) == NRF_ERROR_TIMEOUT);
    assert(waited == 1000000 && feeds > 0);
    waited = feeds = 0;
    assert(fm25q04b_erase_sector(0x12345) == NRF_ERROR_TIMEOUT);
    assert(waited == 5000000 && feeds > 0);
    puts("PASS: full 260-byte SPIM page transactions, boundary splits, polling and timeout");
    return 0;
}
