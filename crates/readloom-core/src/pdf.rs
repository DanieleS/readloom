//! PDF access through pdfium: page rendering for reflow and the page's words
//! with their positions.

use pdfium_render::prelude::*;
use serde::Serialize;

use crate::reflow::{Rect, ReflowedPage};

/// A rendered page, 8-bit grey.
pub struct GreyPage {
    pub pixels: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub stride: usize,
    /// Page size in points.
    pub width_pt: f64,
    pub height_pt: f64,
}

pub fn render_grey(page: &PdfPage, scale: f64) -> Result<GreyPage, PdfiumError> {
    let width_pt = page.width().value as f64;
    let height_pt = page.height().value as f64;
    let config = PdfRenderConfig::new()
        .set_target_width((width_pt * scale).round() as Pixels)
        .set_maximum_height((height_pt * scale).round() as Pixels)
        // pdfium aborts on some pages when rendering straight into a Gray
        // bitmap (a CHECK in CPDF_RenderStatus::ProcessForm), so render BGRx
        // and convert.
        .set_format(PdfBitmapFormat::BGRx)
        .use_grayscale_rendering(true)
        .render_form_data(true);
    let bitmap = page.render_with_config(&config)?;
    let width = bitmap.width() as u32;
    let height = bitmap.height() as u32;
    let bgrx = bitmap.as_raw_bytes();
    let src_stride = bgrx.len() / height as usize;
    let mut pixels = Vec::with_capacity(width as usize * height as usize);
    for row in bgrx.chunks_exact(src_stride) {
        for px in row[..width as usize * 4].chunks_exact(4) {
            let (b, g, r) = (px[0] as u32, px[1] as u32, px[2] as u32);
            pixels.push(((r * 77 + g * 150 + b * 29) >> 8) as u8);
        }
    }
    Ok(GreyPage {
        pixels,
        width,
        height,
        stride: width as usize,
        width_pt,
        height_pt,
    })
}

/// A word on the page, in points from the top-left corner.
#[derive(Debug, Clone, Serialize)]
pub struct Word {
    pub text: String,
    pub rect: Rect,
}

pub fn words(page: &PdfPage) -> Result<Vec<Word>, PdfiumError> {
    let height = page.height().value;
    let text = page.text()?;
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut bounds: Option<(f32, f32, f32, f32)> = None; // left, top, right, bottom (top-left origin)
    let mut flush = |cur: &mut String, bounds: &mut Option<(f32, f32, f32, f32)>| {
        if let Some((l, t, r, b)) = bounds.take() {
            if !cur.trim().is_empty() {
                words.push(Word {
                    text: std::mem::take(cur),
                    rect: Rect {
                        x: l,
                        y: t,
                        w: r - l,
                        h: b - t,
                    },
                });
            }
        }
        cur.clear();
    };
    for ch in text.chars().iter() {
        let Some(c) = ch.unicode_char() else { continue };
        if c.is_whitespace() || c == '\u{2}' {
            flush(&mut cur, &mut bounds);
            continue;
        }
        let Ok(r) = ch.loose_bounds() else { continue };
        let (l, t, rr, b) = (
            r.left().value,
            height - r.top().value,
            r.right().value,
            height - r.bottom().value,
        );
        // A big jump back or down starts a new word even without a space.
        if let Some((_, bt, br, bb)) = bounds {
            if l < br - 1.0 || t > bb || b < bt {
                flush(&mut cur, &mut bounds);
            }
        }
        cur.push(c);
        bounds = Some(match bounds {
            None => (l, t, rr, b),
            Some((bl, bt, br, bb)) => (bl.min(l), bt.min(t), br.max(rr), bb.max(b)),
        });
    }
    flush(&mut cur, &mut bounds);
    Ok(words)
}

/// A word placed on the reflowed page.
#[derive(Debug, Clone, Serialize)]
pub struct PlacedWord {
    pub text: String,
    /// In the reflowed bitmap, pixels.
    pub rect: Rect,
}

/// Projects the page's words onto the reflowed page through k2pdfopt's region
/// map. Words outside every region (dropped as margins, headers...) are left out.
pub fn place_words(words: &[Word], page: &ReflowedPage) -> Vec<PlacedWord> {
    words
        .iter()
        .filter_map(|w| {
            let cx = w.rect.x + w.rect.w / 2.0;
            let cy = w.rect.y + w.rect.h / 2.0;
            let m = page.regions.iter().find(|m| {
                cx >= m.src.x && cx <= m.src.x + m.src.w && cy >= m.src.y && cy <= m.src.y + m.src.h
            })?;
            let sx = m.dst.w / m.src.w;
            let sy = m.dst.h / m.src.h;
            Some(PlacedWord {
                text: w.text.clone(),
                rect: Rect {
                    x: m.dst.x + (w.rect.x - m.src.x) * sx,
                    y: m.dst.y + (w.rect.y - m.src.y) * sy,
                    w: w.rect.w * sx,
                    h: w.rect.h * sy,
                },
            })
        })
        .collect()
}
