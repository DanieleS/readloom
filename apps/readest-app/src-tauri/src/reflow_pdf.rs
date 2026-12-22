// PDF reflow (Readloom): pages are rendered with pdfium and reflowed with
// k2pdfopt by `readloom-core`, then cut into PNG strips between text lines.
// The reader asks for a page with `reflow_pdf_page`, which returns the strip
// heights and a key, and loads the strips from the `reflowpdf` scheme
// (`?key=..&strip=..`), so the images reach the WebView through its network
// stack instead of the IPC bridge.
//
// pdfium is loaded at runtime: `libpdfium.so` shipped in the APK's jniLibs on
// Android; elsewhere READLOOM_PDFIUM_LIB, a copy next to the executable, or the
// system's. Without it the command fails and the reader opens the PDF as usual.

use std::collections::hash_map::DefaultHasher;
use std::collections::VecDeque;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

use pdfium_render::prelude::{Pdfium, PdfiumError};
use readloom_core::page::{reflow_page, tint_png, PageRequest, ReflowedStrips};
use serde::Serialize;
use tauri::http::{Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use crate::range_file::is_safe_path;

/// Scheme name; the WebView reaches it at `http://reflowpdf.localhost/` on
/// Android and Windows, `reflowpdf://localhost/` elsewhere.
pub const SCHEME: &str = "reflowpdf";

/// Reflowed pages kept in memory: the ones on screen, the prefetched next one,
/// and a few behind for paging back.
const CACHED_PAGES: usize = 12;

static PDFIUM: OnceLock<Result<Pdfium, String>> = OnceLock::new();
static CACHE: Mutex<VecDeque<(u64, Arc<ReflowedStrips>)>> = Mutex::new(VecDeque::new());

fn bind_pdfium() -> Result<Pdfium, PdfiumError> {
    if cfg!(target_os = "android") {
        return Pdfium::bind_to_library("libpdfium.so").map(Pdfium::new);
    }
    if let Ok(path) = std::env::var("READLOOM_PDFIUM_LIB") {
        return Pdfium::bind_to_library(path).map(Pdfium::new);
    }
    let beside_exe = std::env::current_exe()
        .ok()
        .and_then(|exe| {
            exe.parent()
                .map(Pdfium::pdfium_platform_library_name_at_path)
        })
        .and_then(|lib| Pdfium::bind_to_library(lib).ok());
    match beside_exe {
        Some(bindings) => Ok(Pdfium::new(bindings)),
        None => Pdfium::bind_to_system_library().map(Pdfium::new),
    }
}

fn pdfium() -> Result<&'static Pdfium, String> {
    PDFIUM
        .get_or_init(|| bind_pdfium().map_err(|e| format!("pdfium not available: {e}")))
        .as_ref()
        .map_err(Clone::clone)
}

fn cache_get(key: u64) -> Option<Arc<ReflowedStrips>> {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    let pos = cache.iter().position(|(k, _)| *k == key)?;
    let entry = cache.remove(pos)?;
    let strips = entry.1.clone();
    cache.push_back(entry);
    Some(strips)
}

fn cache_put(key: u64, strips: Arc<ReflowedStrips>) {
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|(k, _)| *k != key);
    cache.push_back((key, strips));
    while cache.len() > CACHED_PAGES {
        cache.pop_front();
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReflowedPageInfo {
    /// Pass to the `reflowpdf` scheme with a strip index.
    pub key: String,
    pub width: u32,
    pub heights: Vec<u32>,
    /// How much of the page's content comes before each strip, 0..1.
    pub starts: Vec<f64>,
}

#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn reflow_pdf_page<R: Runtime>(
    app: AppHandle<R>,
    path: String,
    page: u16,
    width: u32,
    height: u32,
    dpi: u32,
    text_scale: f64,
    quality: f64,
    line_height: Option<f64>,
    justify: Option<bool>,
) -> Result<ReflowedPageInfo, String> {
    let file = PathBuf::from(&path);
    if !is_safe_path(&file) || !app.asset_protocol_scope().is_allowed(&file) {
        return Err("path not allowed".into());
    }
    let req = PageRequest {
        width: width.clamp(200, 4000),
        height: height.clamp(200, 8000),
        dpi: dpi.clamp(72, 800),
        text_scale: text_scale.clamp(0.3, 4.0),
        quality: quality.clamp(0.3, 2.0),
        line_height: line_height.map(|h| h.clamp(0.8, 4.0)),
        justify,
    };
    let mut hasher = DefaultHasher::new();
    (&path, page, req.width, req.height, req.dpi).hash(&mut hasher);
    (req.text_scale.to_bits(), req.quality.to_bits()).hash(&mut hasher);
    (req.line_height.map(f64::to_bits), req.justify).hash(&mut hasher);
    let key = hasher.finish();

    let strips = match cache_get(key) {
        Some(strips) => strips,
        None => {
            let strips = tauri::async_runtime::spawn_blocking(move || {
                let pdfium = pdfium()?;
                let doc = pdfium
                    .load_pdf_from_file(&file, None)
                    .map_err(|e| format!("failed to open the PDF: {e}"))?;
                let pdf_page = doc
                    .pages()
                    .get(page as i32)
                    .map_err(|e| format!("no page {page}: {e}"))?;
                reflow_page(&pdf_page, &req).map_err(|e| e.to_string())
            })
            .await
            .map_err(|e| format!("reflow task failed: {e}"))??;
            let strips = Arc::new(strips);
            cache_put(key, strips.clone());
            strips
        }
    };
    Ok(ReflowedPageInfo {
        key: format!("{key:016x}"),
        width: strips.width,
        heights: strips.strips.iter().map(|s| s.height).collect(),
        starts: strips.strips.iter().map(|s| s.start).collect(),
    })
}

/// `rrggbb` as RGB.
fn parse_ink(hex: &str) -> Option<[u8; 3]> {
    if hex.len() != 6 {
        return None;
    }
    let v = u32::from_str_radix(hex, 16).ok()?;
    Some([(v >> 16) as u8, (v >> 8) as u8, v as u8])
}

fn query_param<'a>(query: &'a str, name: &str) -> Option<&'a str> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == name).then_some(v)
    })
}

pub fn handle<R: Runtime>(
    _ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let query = request.uri().query().unwrap_or("");
    let key = query_param(query, "key").and_then(|k| u64::from_str_radix(k, 16).ok());
    let strip = query_param(query, "strip").and_then(|s| s.parse::<usize>().ok());
    let ink = query_param(query, "ink").and_then(parse_ink);
    let png = key
        .zip(strip)
        .and_then(|(key, strip)| Some(cache_get(key)?.strips.get(strip)?.png.clone()))
        .and_then(|png| match ink {
            Some(rgb) => tint_png(&png, rgb).ok(),
            None => Some(png),
        });
    let response = match png {
        Some(png) => Response::builder()
            .status(StatusCode::OK)
            .header("Access-Control-Allow-Origin", "*")
            .header("Content-Type", "image/png")
            .header("Cache-Control", "max-age=3600")
            .body(png),
        None => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .header("Access-Control-Allow-Origin", "*")
            .body(Vec::new()),
    };
    responder.respond(response.unwrap());
}

#[cfg(test)]
mod tests {
    use super::{parse_ink, query_param};

    #[test]
    fn parses_ink_colours() {
        assert_eq!(parse_ink("0a14ff"), Some([10, 20, 255]));
        assert_eq!(parse_ink("fff"), None);
        assert_eq!(parse_ink("zzzzzz"), None);
    }

    #[test]
    fn reads_query_params() {
        assert_eq!(query_param("key=00ff&strip=3", "key"), Some("00ff"));
        assert_eq!(query_param("key=00ff&strip=3", "strip"), Some("3"));
        assert_eq!(query_param("key=00ff", "strip"), None);
    }
}
