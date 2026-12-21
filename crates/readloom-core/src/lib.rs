//! Readloom's shared core: PDF rendering and reflow.
//!
//! This is the first piece of the Rust core. Today it is used by a test
//! binary (`reflow-spike`); later by the Tauri app and through UniFFI.

pub mod page;
pub mod pdf;
pub mod reflow;
