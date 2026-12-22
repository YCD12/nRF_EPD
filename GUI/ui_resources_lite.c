#include "builtin_calendar_resources.h"
#include "ui_clock_parts.inc"
bool ui_resources_init(void) { return true; }
bool ui_resources_retry_init(void) { return true; }
void ui_resources_invalidate(void) {}
bool ui_resources_ready(void) { return true; }
uint32_t ui_resources_revision(void) { return 1; }
uint8_t ui_resources_count(void) { return BUILTIN_CALENDAR_COMPONENT_COUNT; }
const ui_component_t *ui_resource_at(uint8_t i) {
    return i<BUILTIN_CALENDAR_COMPONENT_COUNT ? &builtin_calendar_components[i] : 0;
}
const ui_component_t *ui_resource_component(ui_component_id_t id) {
    for(uint8_t i=0;i<ui_resources_count();i++) if(builtin_calendar_components[i].id==id) return ui_resource_at(i);
    return 0;
}
bool ui_resource_params(const ui_component_t *c,int16_t *p) { return builtin_calendar_ui_params(c,p); }
bool ui_resource_text(const ui_component_t *c,uint8_t i,char *s,uint16_t n) { return builtin_calendar_ui_text(c,i,s,n); }
uint8_t ui_resources_todo_capacity(uint8_t h) { (void)h;return 0; }
const ui_component_t *ui_resources_clock_prepare(bool full, uint16_t w, uint16_t h,
                                                 clock_refresh_geom_t *g, int16_t *params) {
    (void)full;
    (void)w;
    (void)h;
    (void)g;
    (void)params;
    return NULL;
}
bool ui_resources_clock_geom(bool full,uint16_t w,uint16_t h,clock_refresh_geom_t *g) {
    (void)full;(void)w;(void)h;(void)g;return false;
}
void ui_resource_clock_layout(const ui_component_t *c,const int16_t *s,ui_clock_layout_t *l) {
    (void)c;(void)s; *l=(ui_clock_layout_t){0};
}
