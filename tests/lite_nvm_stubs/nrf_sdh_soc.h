#ifndef LITE_TEST_NRF_SDH_SOC_H
#define LITE_TEST_NRF_SDH_SOC_H
typedef struct {
    unsigned priority;
    void (*handler)(uint32_t,void *);
    void *context;
} test_soc_observer_t;
#define NRF_SDH_SOC_OBSERVER(name,priority,handler,context) \
    static const test_soc_observer_t name={priority,handler,context}
#endif
