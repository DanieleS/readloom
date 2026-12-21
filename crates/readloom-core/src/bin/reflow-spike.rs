//! Spike: reflow pages of a PDF with pdfium + k2pdfopt and write PNGs.
//!
//! reflow-spike <file.pdf> [--out DIR] [--pages 1-5] [--pdfium PATH]
//!              [--width 1080] [--height 2340] [--dpi 420]
//!              [--font-size 1.0] [--quality 1.0] [--columns 2] [--debug]
//!
//! For each page it writes `pNNN.png` (the reflowed page), `pNNN.json` (word
//! regions, words placed on the reflowed page, line breaks) and, with
//! `--debug`, `pNNN-boxes.png` with the placed words outlined. It prints
//! render and reflow times per page.

use std::path::PathBuf;
use std::time::Instant;

use image::{GrayImage, Rgb, RgbImage};
use pdfium_render::prelude::*;
use readloom_core::pdf::{place_words, render_grey, words};
use readloom_core::reflow::{reflow, Bitmap, ReflowOptions};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut file = None;
    let mut out = PathBuf::from("reflow-out");
    let mut pages: Option<(i32, i32)> = None;
    let mut pdfium_path: Option<String> = None;
    let mut debug = false;
    let mut opts = ReflowOptions::default();
    while let Some(a) = args.next() {
        let mut val = || args.next().expect("missing value");
        match a.as_str() {
            "--out" => out = val().into(),
            "--pages" => {
                let v = val();
                let (a, b) = v.split_once('-').unwrap_or((&v, &v));
                pages = Some((a.parse()?, b.parse()?));
            }
            "--pdfium" => pdfium_path = Some(val()),
            "--width" => opts.width = val().parse()?,
            "--height" => opts.height = val().parse()?,
            "--dpi" => opts.dpi = val().parse()?,
            "--font-size" => opts.font_size = val().parse()?,
            "--quality" => opts.quality = val().parse()?,
            "--columns" => opts.max_columns = val().parse()?,
            "--margin" => opts.margin = val().parse()?,
            "--debug" => debug = true,
            _ if file.is_none() => file = Some(a),
            _ => return Err(format!("unknown argument {a}").into()),
        }
    }
    let file = file.ok_or("usage: reflow-spike <file.pdf> [options]")?;
    std::fs::create_dir_all(&out)?;

    let bindings = match &pdfium_path {
        Some(p) => Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path(p))
            .or_else(|_| Pdfium::bind_to_library(p))?,
        None => Pdfium::bind_to_library(Pdfium::pdfium_platform_library_name_at_path("./"))
            .or_else(|_| Pdfium::bind_to_system_library())?,
    };
    let pdfium = Pdfium::new(bindings);
    let t = Instant::now();
    let doc = pdfium.load_pdf_from_file(&file, None)?;
    println!("open: {:.0} ms, {} pages", ms(t), doc.pages().len());

    let n = doc.pages().len();
    let (first, last) = pages.unwrap_or((1, n.min(10)));
    let (mut tr, mut tf, mut tw) = (0.0, 0.0, 0.0);
    for no in first..=last.min(n) {
        let page = doc.pages().get(no - 1)?;
        let scale = opts.render_scale(page.width().value as f64);

        let t = Instant::now();
        let grey = render_grey(&page, scale)?;
        let r_ms = ms(t);

        let t = Instant::now();
        let bitmap = Bitmap {
            pixels: &grey.pixels,
            width: grey.width,
            height: grey.height,
            stride: grey.stride,
            bytes_per_pixel: 1,
        };
        let page_bbox = (0.0, 0.0, grey.width_pt, grey.height_pt);
        let reflowed = reflow(&bitmap, scale, page_bbox, &opts)?;
        let f_ms = ms(t);

        let t = Instant::now();
        let placed = place_words(&words(&page)?, &reflowed);
        let w_ms = ms(t);

        tr += r_ms;
        tf += f_ms;
        tw += w_ms;
        println!(
            "page {no:>4}: src {}x{} -> {}x{} ({:.1} screens), render {r_ms:>5.0} ms, reflow {f_ms:>5.0} ms, words {w_ms:>4.0} ms, {} regions, {} words placed",
            grey.width,
            grey.height,
            reflowed.width,
            reflowed.height,
            reflowed.height as f64 / opts.height as f64,
            reflowed.regions.len(),
            placed.len()
        );

        let stem = out.join(format!("p{no:03}"));
        let img = if reflowed.bytes_per_pixel == 1 {
            GrayImage::from_raw(reflowed.width, reflowed.height, reflowed.pixels.clone())
                .ok_or("bad bitmap")?
        } else {
            image::DynamicImage::ImageRgb8(
                RgbImage::from_raw(reflowed.width, reflowed.height, reflowed.pixels.clone())
                    .ok_or("bad bitmap")?,
            )
            .to_luma8()
        };
        img.save(stem.with_extension("png"))?;
        if debug {
            let mut dbg = image::DynamicImage::ImageLuma8(img.clone()).to_rgb8();
            for w in &placed {
                outline(
                    &mut dbg,
                    w.rect.x,
                    w.rect.y,
                    w.rect.w,
                    w.rect.h,
                    Rgb([220, 30, 30]),
                );
            }
            for y in reflowed.line_breaks() {
                for x in (0..dbg.width()).step_by(4) {
                    if y < dbg.height() {
                        dbg.put_pixel(x, y, Rgb([30, 120, 220]));
                    }
                }
            }
            dbg.save(format!("{}-boxes.png", stem.display()))?;
        }
        let json = serde_json::json!({
            "page": no,
            "width": reflowed.width,
            "height": reflowed.height,
            "line_breaks": reflowed.line_breaks(),
            "regions": reflowed.regions,
            "words": placed,
        });
        std::fs::write(
            stem.with_extension("json"),
            serde_json::to_vec_pretty(&json)?,
        )?;
    }
    let count = (last.min(n) - first + 1) as f64;
    println!(
        "average per page: render {:.0} ms, reflow {:.0} ms, words {:.0} ms",
        tr / count,
        tf / count,
        tw / count
    );
    Ok(())
}

fn ms(t: Instant) -> f64 {
    t.elapsed().as_secs_f64() * 1000.0
}

fn outline(img: &mut RgbImage, x: f32, y: f32, w: f32, h: f32, c: Rgb<u8>) {
    let (x0, y0) = (x.max(0.0) as u32, y.max(0.0) as u32);
    let x1 = ((x + w) as u32).min(img.width().saturating_sub(1));
    let y1 = ((y + h) as u32).min(img.height().saturating_sub(1));
    for xx in x0..=x1 {
        img.put_pixel(xx, y0.min(y1), c);
        img.put_pixel(xx, y1, c);
    }
    for yy in y0..=y1 {
        img.put_pixel(x0.min(x1), yy, c);
        img.put_pixel(x1, yy, c);
    }
}
