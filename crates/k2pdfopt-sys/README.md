# k2pdfopt-sys

Builds [libk2pdfopt](https://github.com/koreader/libk2pdfopt) (KOReader's library
build of willus.com's k2pdfopt) and [leptonica](https://github.com/DanBloomberg/leptonica)
with the `cc` crate, plus `shim/k2shim.c`: a small C API over the per-page reflow
(`k2pdfopt_reflow_bmp`), so Rust never depends on `KOPTContext`'s layout.

Only the reflow path is compiled: no tesseract (OCR), and no MuPDF, zlib or libpng
(the caller renders the page). It needs nothing but a C compiler, so the same build
works for Android (NDK), Apple and desktop targets.

Vendored as submodules (shallow):

| Path | Upstream | Version | License |
| --- | --- | --- | --- |
| `vendor/libk2pdfopt` | koreader/libk2pdfopt | `64aa9cc` (2026-10-04) | AGPL-3.0-or-later |
| `vendor/leptonica` | DanBloomberg/leptonica | 1.87.0 (the one KOReader pins) | BSD-2-Clause |

Not built yet: KOReader's leptonica patch (`dewarpBuildPageModel_ex`), so
"straighten" is a no-op.

libk2pdfopt keeps global state: calls are serialised by the wrapper in `readloom-core`.
