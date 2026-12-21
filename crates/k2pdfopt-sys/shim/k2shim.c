/*
** k2shim.c  See k2shim.h.
**
** Part of Readloom. AGPL-3.0-or-later, like libk2pdfopt.
*/
#include <stdlib.h>
#include <string.h>

#include "k2shim.h"
#include "setting.h"
#include "koptreflow.h"

void k2shim_default_params(K2ReflowParams *p)
{
    /* KOReader's defaults (frontend/document/koptinterface.lua, defaults.lua) */
    memset(p, 0, sizeof(*p));
    p->dev_width = 600;
    p->dev_height = 800;
    p->dev_dpi = 160;
    p->zoom = 1.0;
    p->quality = 1.0;
    p->margin = 0.06;
    p->line_spacing = 1.2;
    p->word_spacing = -0.2;
    p->contrast = 1.0;
    p->defect_size = 1.0;
    p->columns = 2;
    p->justification = -1;
    p->wrap = 1;
    p->indent = 1;
    p->trim = 1;
}

static void fill_context(KOPTContext *kc, const K2ReflowParams *p)
{
    memset(kc, 0, sizeof(*kc));
    kc->trim = p->trim;
    kc->wrap = p->wrap;
    kc->white_threshold = -1;
    kc->paint_white_threshold = 0;
    kc->indent = p->indent;
    kc->rotate = p->rotate;
    kc->columns = p->columns;
    kc->dev_dpi = p->dev_dpi;
    kc->dev_width = p->dev_width;
    kc->dev_height = p->dev_height;
    kc->page_width = p->dev_width;
    kc->page_height = p->dev_height;
    kc->straighten = p->straighten;
    kc->justification = p->justification;
    kc->read_max_width = 3000;
    kc->read_max_height = 4000;
    kc->writing_direction = p->writing_direction;
    kc->zoom = p->zoom;
    kc->margin = p->margin;
    kc->quality = p->quality;
    kc->contrast = p->contrast;
    kc->defect_size = p->defect_size;
    kc->line_spacing = p->line_spacing;
    kc->word_spacing = p->word_spacing;
    kc->shrink_factor = 0.9;
    kc->bbox.x0 = (float)p->bbox_x0;
    kc->bbox.y0 = (float)p->bbox_y0;
    kc->bbox.x1 = (float)p->bbox_x1;
    kc->bbox.y1 = (float)p->bbox_y1;
    bmp_init(&kc->src);
    bmp_init(&kc->dst);
    wrectmaps_init(&kc->rectmaps);
}

static void free_context(KOPTContext *kc)
{
    bmp_free(&kc->src);
    bmp_free(&kc->dst);
    if (kc->rboxa) boxaDestroy(&kc->rboxa);
    if (kc->nboxa) boxaDestroy(&kc->nboxa);
    if (kc->rnai) numaDestroy(&kc->rnai);
    if (kc->nnai) numaDestroy(&kc->nnai);
    wrectmaps_free(&kc->rectmaps);
}

int k2shim_reflow(const K2ReflowParams *params, const uint8_t *src, int width,
                  int height, int bpp, int stride, K2ReflowResult *out)
{
    KOPTContext kc;
    int i, bw, src_dpi;

    memset(out, 0, sizeof(*out));
    if (!params || !src || width <= 0 || height <= 0 || (bpp != 8 && bpp != 24))
        return -1;

    fill_context(&kc, params);

    /* Source bitmap */
    kc.src.width = width;
    kc.src.height = height;
    kc.src.bpp = bpp;
    if (!bmp_alloc(&kc.src)) {
        free_context(&kc);
        return -2;
    }
    if (bpp == 8)
        for (i = 0; i < 256; i++)
            kc.src.red[i] = kc.src.green[i] = kc.src.blue[i] = i;
    bw = bmp_bytewidth(&kc.src);
    for (i = 0; i < height; i++)
        memcpy(bmp_rowptr_from_top(&kc.src, i), src + (size_t)i * stride, bw);
    kc.page_width = width;
    kc.page_height = height;

    /* k2pdfopt_reflow_bmp frees src */
    k2pdfopt_reflow_bmp(&kc);

    if (kc.dst.width <= 0 || kc.dst.height <= 0) {
        free_context(&kc);
        return -3;
    }

    out->width = kc.dst.width;
    out->height = kc.dst.height;
    out->bpp = kc.dst.bpp;
    bw = bmp_bytewidth(&kc.dst);
    out->pixels = malloc((size_t)bw * kc.dst.height);
    if (!out->pixels) {
        free_context(&kc);
        return -2;
    }
    for (i = 0; i < kc.dst.height; i++)
        memcpy(out->pixels + (size_t)i * bw, bmp_rowptr_from_top(&kc.dst, i), bw);
    /* 8-bit output holds grey levels directly (dst's palette is not set) */

    /* Word regions: same source-to-points conversion as koptreflow.c */
    src_dpi = (int)(params->dev_dpi * params->quality);
    if (kc.rectmaps.n > 0) {
        out->maps = calloc(kc.rectmaps.n, sizeof(K2RectMap));
        if (out->maps) {
            out->nmaps = kc.rectmaps.n;
            for (i = 0; i < kc.rectmaps.n; i++) {
                WRECTMAP *m = &kc.rectmaps.wrectmap[i];
                double sx = src_dpi / m->srcdpiw / params->zoom;
                double sy = src_dpi / m->srcdpih / params->zoom;
                out->maps[i].src.x = (float)(m->coords[0].x * sx + params->bbox_x0);
                out->maps[i].src.y = (float)(m->coords[0].y * sy + params->bbox_y0);
                out->maps[i].src.w = (float)(m->coords[2].x * sx);
                out->maps[i].src.h = (float)(m->coords[2].y * sy);
                out->maps[i].dst.x = (float)m->coords[1].x;
                out->maps[i].dst.y = (float)m->coords[1].y;
                out->maps[i].dst.w = (float)m->coords[2].x;
                out->maps[i].dst.h = (float)m->coords[2].y;
            }
        }
    }

    free_context(&kc);
    return 0;
}

void k2shim_free_result(K2ReflowResult *res)
{
    if (!res) return;
    free(res->pixels);
    free(res->maps);
    memset(res, 0, sizeof(*res));
}
