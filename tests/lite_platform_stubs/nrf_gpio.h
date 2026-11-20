#ifndef TEST_LITE_GPIO_H
#define TEST_LITE_GPIO_H
static inline void nrf_gpio_pin_set(unsigned pin) { (void)pin; }
static inline void nrf_gpio_cfg_output(unsigned pin) { (void)pin; }
static inline void nrf_gpio_cfg_default(unsigned pin) { (void)pin; }
#endif
