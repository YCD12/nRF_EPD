/* Compare every BMP glyph's metrics and draw stream between the shared reader
 * and the lite internal-only reader using the unchanged production font data. */
#include "fonts.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
static uint32_t digest=2166136261U;
static void mix(uint32_t value) { digest=(digest^value)*16777619U; }
static void line(u8g2_font_t *font, int16_t x, int16_t y, int16_t len,
                 uint8_t dir, uint16_t color) {
    (void)font; mix((uint16_t)x); mix((uint16_t)y); mix(len); mix(dir); mix(color);
}
#if U8G2_INTERNAL_FONTS_ONLY
static int unexpected_read(const void *ctx,uint32_t off,uint8_t *data,size_t len) {
    (void)ctx;(void)off;(void)data;(void)len; assert(0); return -1;
}
#endif
int main(void) {
    const uint8_t *fonts[]={u8g2_font_wqy9_t_lunar,u8g2_font_wqy12_t_lunar,
                            u8g2_font_helvB18_tn};
    u8g2_font_t ctx={0};
    ctx.draw_hv_line=line;
    for(unsigned f=0;f<3;f++) {
        u8g2_SetFont(&ctx,fonts[f]);
        u8g2_SetForegroundColor(&ctx,0); u8g2_SetBackgroundColor(&ctx,1);
        u8g2_SetFontMode(&ctx,1);
#if U8G2_INTERNAL_FONTS_ONLY
        u8g2_font_source_t external={.read=unexpected_read,.length=256};
        u8g2_SetExternalFont(&ctx,&external);
        assert(ctx.font==fonts[f] && ctx.font_source.read==NULL);
#endif
        unsigned count=0;
        for(uint32_t cp=0;cp<=UINT16_MAX;cp++) {
            if(!u8g2_IsGlyph(&ctx,(uint16_t)cp)) continue;
            ++count; mix(cp); mix((uint8_t)u8g2_GetGlyphWidth(&ctx,cp));
            mix((uint8_t)ctx.glyph_x_offset);
            mix(u8g2_DrawGlyph(&ctx,10,40,cp));
            assert(!ctx.font_read_error && !ctx.font_frame_io_error);
        }
        assert(count>10); mix(count);
    }
    printf("%08lx\n",(unsigned long)digest);
}
