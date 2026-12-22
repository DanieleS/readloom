//! One reflowed PDF page, ready for a reader: rendered with pdfium, reflowed
//! with k2pdfopt, cut into PNG strips between text lines.

use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ExtendedColorType, ImageEncoder};
use pdfium_render::prelude::*;

use crate::pdf::render_grey;
use crate::reflow::{reflow, Bitmap, ReflowOptions, RegionMap};

/// What the reader asks for: the column it shows the page in.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PageRequest {
    /// Column size in device pixels and the screen's dpi.
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    /// Text size relative to its printed size (1.0 = as printed).
    pub text_scale: f64,
    /// Source render quality, 0.5..2.0: below 1 is faster and a little softer.
    pub quality: f64,
    /// Line height as a multiple of the text size, as in CSS; `None` keeps the
    /// PDF's own spacing.
    pub line_height: Option<f64>,
    /// `Some(true)` justifies the text, `Some(false)` aligns it to the left;
    /// `None` keeps the PDF's own alignment.
    pub justify: Option<bool>,
}

pub struct Strip {
    pub height: u32,
    /// How much of the page's content comes before the strip, 0..1. Measured on
    /// the source page, so the same text keeps its value in any layout.
    pub start: f64,
    pub png: Vec<u8>,
}

pub struct ReflowedStrips {
    pub width: u32,
    pub strips: Vec<Strip>,
}

#[derive(Debug)]
pub enum PageError {
    Pdfium(PdfiumError),
    Reflow(crate::reflow::ReflowError),
    Encode(image::ImageError),
}

impl std::fmt::Display for PageError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PageError::Pdfium(e) => write!(f, "pdfium: {e}"),
            PageError::Reflow(e) => write!(f, "{e}"),
            PageError::Encode(e) => write!(f, "png: {e}"),
        }
    }
}

impl std::error::Error for PageError {}

/// Strips are cut between text lines once they reach this height.
const STRIP_TARGET_HEIGHT: u32 = 480;

/// KOReader's `font_size` for a page `page_width_pt` wide, such that text comes
/// out `text_scale` times its printed size: k2pdfopt renders at
/// `1.5 × font_size × width / page_width` px per point and we want
/// `text_scale × dpi / 72`.
pub fn font_size_for(req: &PageRequest, page_width_pt: f64) -> f64 {
    req.text_scale * req.dpi as f64 / 72.0 * page_width_pt / (1.5 * req.width as f64)
}

/// k2pdfopt counts line spacing in single-spaced lines, 1.2 times the text size.
const SINGLE_SPACING: f64 = 1.2;

/// k2pdfopt's `line_spacing`: negative keeps the source's spacing up to a limit.
fn line_spacing_for(line_height: Option<f64>) -> f64 {
    line_height.map_or(-1.2, |h| h / SINGLE_SPACING)
}

fn justification_for(justify: Option<bool>) -> i32 {
    match justify {
        None => -1,
        Some(false) => 0,
        Some(true) => 3,
    }
}

/// How much of the page's content lies above each strip, 0..1, by the area the
/// regions take on the source page.
pub fn strip_starts(heights: &[u32], regions: &[RegionMap]) -> Vec<f64> {
    let area = |r: &RegionMap| r.src.w as f64 * r.src.h as f64;
    let total: f64 = regions.iter().map(area).sum();
    let mut top = 0;
    heights
        .iter()
        .map(|h| {
            let above = regions
                .iter()
                .filter(|r| r.dst.y + r.dst.h / 2.0 < top as f32)
                .map(area)
                .sum::<f64>();
            top += h;
            if total > 0.0 {
                above / total + 0.0 // an empty sum is -0.0
            } else {
                0.0
            }
        })
        .collect()
}

/// Where to cut a page `height` px tall into strips of about `target` px,
/// only at `breaks` (gaps between lines). Returns the strip heights.
pub fn strip_heights(height: u32, breaks: &[u32], target: u32) -> Vec<u32> {
    let mut heights = Vec::new();
    let mut top = 0;
    for &b in breaks {
        if b > top && b < height && b - top >= target {
            heights.push(b - top);
            top = b;
        }
    }
    if height > top {
        heights.push(height - top);
    }
    heights
}

/// Grey pixels as black ink on a transparent ground (grey+alpha pairs), so the
/// reader can draw the text in its theme's colour through a CSS mask.
pub fn ink_mask(grey: &[u8]) -> Vec<u8> {
    grey.iter().flat_map(|&v| [0, 255 - v]).collect()
}

/// A strip (as `reflow_page` encodes it) with its ink in `rgb`. The reader
/// asks for the theme's text colour: plain pixels, as a mask or a filter
/// can be lost when the page is captured for a page-turn animation.
pub fn tint_png(png: &[u8], rgb: [u8; 3]) -> Result<Vec<u8>, PageError> {
    let strip = image::load_from_memory_with_format(png, image::ImageFormat::Png)
        .map_err(PageError::Encode)?
        .into_luma_alpha8();
    let (width, height) = strip.dimensions();
    let pixels: Vec<u8> = strip
        .pixels()
        .flat_map(|p| [rgb[0], rgb[1], rgb[2], p.0[1]])
        .collect();
    encode_png(&pixels, width, height, ExtendedColorType::Rgba8)
}

fn encode_png(
    pixels: &[u8],
    width: u32,
    height: u32,
    color: ExtendedColorType,
) -> Result<Vec<u8>, PageError> {
    let mut png = Vec::new();
    PngEncoder::new_with_quality(&mut png, CompressionType::Fast, FilterType::Adaptive)
        .write_image(pixels, width, height, color)
        .map_err(PageError::Encode)?;
    Ok(png)
}

pub fn reflow_page(page: &PdfPage, req: &PageRequest) -> Result<ReflowedStrips, PageError> {
    let page_width_pt = page.width().value as f64;
    let opts = ReflowOptions {
        width: req.width,
        height: req.height,
        dpi: req.dpi,
        font_size: font_size_for(req, page_width_pt),
        quality: req.quality,
        // The reader adds its own margins around the column.
        margin: 0.05,
        line_spacing: line_spacing_for(req.line_height),
        justification: justification_for(req.justify),
        ..Default::default()
    };
    let scale = opts.render_scale(page_width_pt);
    let grey = render_grey(page, scale).map_err(PageError::Pdfium)?;
    let bitmap = Bitmap {
        pixels: &grey.pixels,
        width: grey.width,
        height: grey.height,
        stride: grey.stride,
        bytes_per_pixel: 1,
    };
    let reflowed = reflow(
        &bitmap,
        scale,
        (0.0, 0.0, grey.width_pt, grey.height_pt),
        &opts,
    )
    .map_err(PageError::Reflow)?;

    let row = (reflowed.width * reflowed.bytes_per_pixel) as usize;
    let mut strips = Vec::new();
    let mut top = 0usize;
    let heights = strip_heights(
        reflowed.height,
        &reflowed.line_breaks(),
        STRIP_TARGET_HEIGHT,
    );
    let starts = strip_starts(&heights, &reflowed.regions);
    for (h, start) in heights.into_iter().zip(starts) {
        let rows = &reflowed.pixels[top * row..(top + h as usize) * row];
        let png = if reflowed.bytes_per_pixel == 1 {
            encode_png(&ink_mask(rows), reflowed.width, h, ExtendedColorType::La8)?
        } else {
            encode_png(rows, reflowed.width, h, ExtendedColorType::Rgb8)?
        };
        strips.push(Strip {
            height: h,
            start,
            png,
        });
        top += h as usize;
    }
    Ok(ReflowedStrips {
        width: reflowed.width,
        strips,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::reflow::Rect;

    #[test]
    fn tint_png_paints_the_ink_and_keeps_its_coverage() {
        let png = encode_png(&ink_mask(&[255, 0, 128]), 3, 1, ExtendedColorType::La8).unwrap();
        let tinted = image::load_from_memory(&tint_png(&png, [10, 20, 30]).unwrap())
            .unwrap()
            .into_rgba8();
        assert_eq!(
            tinted.into_raw(),
            vec![10, 20, 30, 0, 10, 20, 30, 255, 10, 20, 30, 127]
        );
    }

    #[test]
    fn ink_mask_makes_white_transparent_and_black_opaque() {
        assert_eq!(ink_mask(&[255, 0, 128]), vec![0, 0, 0, 255, 0, 127]);
    }

    #[test]
    fn strip_starts_follow_the_source_content_not_the_layout() {
        let region = |src_w: f32, y: f32, h: f32| RegionMap {
            src: Rect {
                x: 0.0,
                y: 0.0,
                w: src_w,
                h: 10.0,
            },
            dst: Rect {
                x: 0.0,
                y,
                w: 100.0,
                h,
            },
        };
        // The same three regions, laid out small and then large.
        let small = [
            region(50.0, 0.0, 20.0),
            region(25.0, 20.0, 20.0),
            region(25.0, 40.0, 20.0),
        ];
        let large = [
            region(50.0, 0.0, 90.0),
            region(25.0, 90.0, 50.0),
            region(25.0, 140.0, 40.0),
        ];
        assert_eq!(strip_starts(&[20, 20, 20], &small), vec![0.0, 0.5, 0.75]);
        assert_eq!(strip_starts(&[90, 50, 40], &large), vec![0.0, 0.5, 0.75]);
        // A page with no mapped region (a blank one) starts at 0.
        assert_eq!(strip_starts(&[800], &[]), vec![0.0]);
    }

    #[test]
    fn reader_settings_become_k2pdfopt_options() {
        // The reader's default line height is close to the spacing used so far (1.2).
        assert!((line_spacing_for(Some(1.4)) - 1.1667).abs() < 0.001);
        assert_eq!(line_spacing_for(None), -1.2);
        assert_eq!(justification_for(Some(true)), 3);
        assert_eq!(justification_for(Some(false)), 0);
        assert_eq!(justification_for(None), -1);
    }

    #[test]
    fn strips_cut_only_at_line_breaks_once_tall_enough() {
        assert_eq!(
            strip_heights(1000, &[100, 300, 520, 700, 990], 480),
            vec![520, 480]
        );
        // No break: one strip.
        assert_eq!(strip_heights(800, &[], 480), vec![800]);
        // Breaks too close to each other never make a strip shorter than the target,
        // except the last one.
        assert_eq!(strip_heights(600, &[50, 100], 480), vec![600]);
        // Strip heights always add up to the page.
        let h = strip_heights(3423, &[480, 900, 1500, 1990, 2600, 3100], 480);
        assert_eq!(h.iter().sum::<u32>(), 3423);
    }

    #[test]
    fn text_scale_one_is_printed_size() {
        // A letter page on a 1080 px, 420 dpi phone: KOReader's font size 2.2.
        let req = PageRequest {
            width: 1080,
            height: 2340,
            dpi: 420,
            text_scale: 1.0,
            quality: 1.0,
            line_height: None,
            justify: None,
        };
        let fs = font_size_for(&req, 612.0);
        assert!((fs - 2.204).abs() < 0.01, "{fs}");
        let opts = ReflowOptions {
            width: 1080,
            font_size: fs,
            ..Default::default()
        };
        // Rendered at the printed size's pixels per point.
        assert!((opts.render_scale(612.0) - 420.0 / 72.0).abs() < 0.01);
    }
}
