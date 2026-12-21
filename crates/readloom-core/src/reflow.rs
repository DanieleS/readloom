//! Safe wrapper over libk2pdfopt's per-page reflow (see `k2pdfopt-sys`).

use std::sync::Mutex;

use k2pdfopt_sys as sys;
use serde::Serialize;

/// libk2pdfopt keeps global state (willuslib, settings), so one reflow runs at
/// a time in the process. Rendering can still run in parallel upstream.
static K2_LOCK: Mutex<()> = Mutex::new(());

/// User-facing reflow options. Defaults follow KOReader's.
#[derive(Debug, Clone, Copy)]
pub struct ReflowOptions {
    /// Output width/height in device pixels, and the device's dpi.
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    /// Text size relative to fitting the page width (KOReader's "font size").
    pub font_size: f64,
    /// Source render quality, 0.5..2.0 (more = sharper, slower).
    pub quality: f64,
    /// Page margin in inches.
    pub margin: f64,
    pub line_spacing: f64,
    pub word_spacing: f64,
    pub contrast: f64,
    pub defect_size: f64,
    pub max_columns: i32,
    /// -1 auto, 0 left, 1 center, 2 right, 3 full.
    pub justification: i32,
    pub wrap: bool,
    pub indent: bool,
    pub trim: bool,
}

impl Default for ReflowOptions {
    fn default() -> Self {
        Self {
            width: 1080,
            height: 2340,
            dpi: 420,
            font_size: 1.0,
            quality: 1.0,
            margin: 0.10,
            line_spacing: 1.2,
            word_spacing: -0.2,
            contrast: 1.0,
            defect_size: 1.0,
            max_columns: 2,
            justification: 3,
            wrap: true,
            indent: true,
            trim: true,
        }
    }
}

impl ReflowOptions {
    /// Pixels per PDF point to render a page of `page_width_pt` at, so that
    /// the reflowed text has the requested size (KOReader's formula,
    /// `KoptInterface:reflowPage`).
    pub fn render_scale(&self, page_width_pt: f64) -> f64 {
        1.5 * self.font_size * self.quality * self.width as f64 / page_width_pt
    }
}

/// A rendered page, grey (1 byte per pixel) or RGB (3).
pub struct Bitmap<'a> {
    pub pixels: &'a [u8],
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    pub bytes_per_pixel: u32,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl From<sys::K2Rect> for Rect {
    fn from(r: sys::K2Rect) -> Self {
        Rect {
            x: r.x,
            y: r.y,
            w: r.w,
            h: r.h,
        }
    }
}

/// One source region placed in the reflowed page.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct RegionMap {
    /// On the source page, in PDF points from the top-left corner.
    pub src: Rect,
    /// In the reflowed bitmap, in pixels.
    pub dst: Rect,
}

pub struct ReflowedPage {
    pub width: u32,
    pub height: u32,
    /// 1 (grey) or 3 (RGB).
    pub bytes_per_pixel: u32,
    pub pixels: Vec<u8>,
    pub regions: Vec<RegionMap>,
}

#[derive(Debug)]
pub struct ReflowError(pub i32);

impl std::fmt::Display for ReflowError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "k2pdfopt reflow failed ({})", self.0)
    }
}

impl std::error::Error for ReflowError {}

/// Reflows one page. `src` was rendered at `scale` pixels per point from the
/// region `bbox` (x0, y0, x1, y1 in points, top-left origin) of the page.
pub fn reflow(
    src: &Bitmap,
    scale: f64,
    bbox: (f64, f64, f64, f64),
    opts: &ReflowOptions,
) -> Result<ReflowedPage, ReflowError> {
    let mut p = sys::K2ReflowParams::default();
    unsafe { sys::k2shim_default_params(&mut p) };
    p.dev_width = opts.width as i32;
    p.dev_height = opts.height as i32;
    p.dev_dpi = opts.dpi as i32;
    (p.bbox_x0, p.bbox_y0, p.bbox_x1, p.bbox_y1) = bbox;
    p.zoom = scale;
    p.quality = opts.quality;
    p.margin = opts.margin;
    p.line_spacing = opts.line_spacing;
    p.word_spacing = opts.word_spacing;
    // KOReader passes the inverse: k2pdfopt and MuPDF apply gamma differently.
    p.contrast = 1.0 / opts.contrast;
    p.defect_size = opts.defect_size;
    p.columns = opts.max_columns;
    p.justification = opts.justification;
    p.wrap = opts.wrap as i32;
    p.indent = opts.indent as i32;
    p.trim = opts.trim as i32;

    let mut out = sys::K2ReflowResult::default();
    let rc = {
        let _guard = K2_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        unsafe {
            sys::k2shim_reflow(
                &p,
                src.pixels.as_ptr(),
                src.width as i32,
                src.height as i32,
                (src.bytes_per_pixel * 8) as i32,
                src.stride as i32,
                &mut out,
            )
        }
    };
    if rc != 0 {
        return Err(ReflowError(rc));
    }
    let bpp = (out.bpp / 8) as u32;
    let len = out.width as usize * out.height as usize * bpp as usize;
    let page = unsafe {
        ReflowedPage {
            width: out.width as u32,
            height: out.height as u32,
            bytes_per_pixel: bpp,
            pixels: std::slice::from_raw_parts(out.pixels, len).to_vec(),
            regions: if out.maps.is_null() {
                Vec::new()
            } else {
                std::slice::from_raw_parts(out.maps, out.nmaps as usize)
                    .iter()
                    .map(|m| RegionMap {
                        src: m.src.into(),
                        dst: m.dst.into(),
                    })
                    .collect()
            },
        }
    };
    unsafe { sys::k2shim_free_result(&mut out) };
    Ok(page)
}

impl ReflowedPage {
    /// Y positions (pixels) where the page can be cut between two text lines
    /// without slicing through one: the gaps between the regions' rows.
    pub fn line_breaks(&self) -> Vec<u32> {
        let mut spans: Vec<(f32, f32)> = self
            .regions
            .iter()
            .map(|r| (r.dst.y, r.dst.y + r.dst.h))
            .collect();
        spans.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut breaks = Vec::new();
        let mut bottom = f32::MIN;
        for (top, bot) in spans {
            if bottom > f32::MIN && top > bottom {
                breaks.push(((bottom + top) / 2.0).round() as u32);
            }
            bottom = bottom.max(bot);
        }
        breaks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A synthetic page: two columns of "words" (black blocks) on white.
    fn fake_page(w: u32, h: u32) -> Vec<u8> {
        let mut px = vec![255u8; (w * h) as usize];
        for col in 0..2u32 {
            let x0 = 60 + col * (w / 2);
            for line in 0..40u32 {
                let y0 = 80 + line * 30;
                let mut x = x0;
                while x + 40 < x0 + w / 2 - 100 {
                    for y in y0..y0 + 16 {
                        for xx in x..x + 40 {
                            px[(y * w + xx) as usize] = 0;
                        }
                    }
                    x += 52;
                }
            }
        }
        px
    }

    #[test]
    fn reflows_to_requested_width_and_maps_regions() {
        let (w, h) = (1224u32, 1584u32); // letter page at 2 px/pt
        let px = fake_page(w, h);
        let opts = ReflowOptions {
            width: 600,
            height: 800,
            dpi: 160,
            ..Default::default()
        };
        let src = Bitmap {
            pixels: &px,
            width: w,
            height: h,
            stride: w as usize,
            bytes_per_pixel: 1,
        };
        let page = reflow(&src, 2.0, (0.0, 0.0, 612.0, 792.0), &opts).unwrap();
        assert_eq!(page.width, 600);
        assert!(page.height >= 800);
        assert_eq!(page.pixels.len(), (page.width * page.height) as usize);
        assert!(!page.regions.is_empty());
        for r in &page.regions {
            assert!(r.src.x >= 0.0 && r.src.x + r.src.w <= 612.5, "{r:?}");
            assert!(r.dst.x >= 0.0 && r.dst.x + r.dst.w <= 600.5, "{r:?}");
        }
        assert!(!page.line_breaks().is_empty());
    }
}
