/*
** k2shim.h  A small, stable C API over libk2pdfopt's per-page reflow, so the
**           Rust side never depends on the layout of KOPTContext or willuslib.
**
** Part of Readloom. AGPL-3.0-or-later, like libk2pdfopt.
*/
#ifndef K2SHIM_H
#define K2SHIM_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct {
    /* Output device */
    int dev_width;      /* px */
    int dev_height;     /* px */
    int dev_dpi;
    /* Source page bounding box in PDF points (the region that was rendered) */
    double bbox_x0, bbox_y0, bbox_x1, bbox_y1;
    /* Scale the source bitmap was rendered at: pixels per PDF point */
    double zoom;
    double quality;     /* source dpi = dev_dpi * quality */
    double margin;      /* inches */
    double line_spacing;
    double word_spacing; /* < 0: auto */
    double contrast;
    double defect_size;
    int columns;        /* max columns, 1..4 */
    int justification;  /* -1 auto, 0 left, 1 center, 2 right, 3 full */
    int wrap;           /* 1 = re-wrap text lines */
    int indent;         /* 1 = keep paragraph indents */
    int trim;           /* 1 = trim page margins */
    int straighten;     /* needs patched leptonica; ignored otherwise */
    int rotate;
    int writing_direction;
} K2ReflowParams;

typedef struct {
    float x, y, w, h;
} K2Rect;

typedef struct {
    K2Rect src;         /* region on the source page, PDF points, top-left origin */
    K2Rect dst;         /* same region in the reflowed bitmap, pixels */
} K2RectMap;

typedef struct {
    uint8_t *pixels;    /* tightly packed rows, bpp/8 bytes per pixel */
    int width;
    int height;
    int bpp;            /* 8 (grey) or 24 (RGB) */
    K2RectMap *maps;
    int nmaps;
} K2ReflowResult;

/* Reflows one rendered page. `src` is 8-bit grey (bpp 8) or packed RGB
** (bpp 24), `stride` bytes per row. Returns 0 on success. Not reentrant:
** callers serialise calls (see the Rust wrapper). */
int k2shim_reflow(const K2ReflowParams *params, const uint8_t *src, int width,
                  int height, int bpp, int stride, K2ReflowResult *out);

void k2shim_free_result(K2ReflowResult *res);

void k2shim_default_params(K2ReflowParams *p);

#ifdef __cplusplus
}
#endif

#endif
