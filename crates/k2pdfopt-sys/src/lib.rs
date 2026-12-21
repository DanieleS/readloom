//! Raw bindings to `shim/k2shim.h`, a small C API over libk2pdfopt's
//! per-page reflow (the API KOReader uses).
//!
//! libk2pdfopt keeps global state, so calls must be serialised; the safe
//! wrapper lives in `readloom-core`.

#![allow(non_camel_case_types)]

use std::os::raw::c_int;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct K2ReflowParams {
    pub dev_width: c_int,
    pub dev_height: c_int,
    pub dev_dpi: c_int,
    pub bbox_x0: f64,
    pub bbox_y0: f64,
    pub bbox_x1: f64,
    pub bbox_y1: f64,
    pub zoom: f64,
    pub quality: f64,
    pub margin: f64,
    pub line_spacing: f64,
    pub word_spacing: f64,
    pub contrast: f64,
    pub defect_size: f64,
    pub columns: c_int,
    pub justification: c_int,
    pub wrap: c_int,
    pub indent: c_int,
    pub trim: c_int,
    pub straighten: c_int,
    pub rotate: c_int,
    pub writing_direction: c_int,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct K2Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub struct K2RectMap {
    pub src: K2Rect,
    pub dst: K2Rect,
}

#[repr(C)]
#[derive(Debug)]
pub struct K2ReflowResult {
    pub pixels: *mut u8,
    pub width: c_int,
    pub height: c_int,
    pub bpp: c_int,
    pub maps: *mut K2RectMap,
    pub nmaps: c_int,
}

impl Default for K2ReflowResult {
    fn default() -> Self {
        Self {
            pixels: std::ptr::null_mut(),
            width: 0,
            height: 0,
            bpp: 0,
            maps: std::ptr::null_mut(),
            nmaps: 0,
        }
    }
}

extern "C" {
    pub fn k2shim_default_params(p: *mut K2ReflowParams);
    pub fn k2shim_reflow(
        params: *const K2ReflowParams,
        src: *const u8,
        width: c_int,
        height: c_int,
        bpp: c_int,
        stride: c_int,
        out: *mut K2ReflowResult,
    ) -> c_int;
    pub fn k2shim_free_result(res: *mut K2ReflowResult);
}
