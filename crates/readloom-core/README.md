# readloom-core

The start of Readloom's Rust core (see the design notes in the project). Today it holds:

- `pdf`: page rendering and word extraction through pdfium (`pdfium-render`, library loaded at runtime).
- `reflow`: a safe wrapper over libk2pdfopt's per-page reflow (`k2pdfopt-sys`), returning the reflowed bitmap, the map from source regions to reflowed regions, and line breaks.
- `reflow-spike`: a CLI that reflows pages of a PDF to PNGs and prints timings.

## Build

```sh
git submodule update --init --depth 1 crates/k2pdfopt-sys/vendor/libk2pdfopt crates/k2pdfopt-sys/vendor/leptonica
cargo build --release -p readloom-core
```

pdfium comes from [bblanchon/pdfium-binaries](https://github.com/bblanchon/pdfium-binaries):
download `pdfium-<platform>.tgz` and pass its `lib/` folder with `--pdfium`.

### Android arm64

```sh
T=$NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin   # darwin-x86_64 on macOS
export CC_aarch64_linux_android=$T/aarch64-linux-android24-clang \
       AR_aarch64_linux_android=$T/llvm-ar \
       CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER=$T/aarch64-linux-android24-clang
cargo build --release -p readloom-core --target aarch64-linux-android
```

## Run

```sh
reflow-spike paper.pdf --pdfium path/to/pdfium/lib --out out --pages 1-5 \
  --width 1080 --height 2340 --dpi 420 --font-size 2.2 --quality 0.7 --debug
```

`--font-size` follows KOReader: the page is rendered at
`1.5 × font_size × quality × width / page_width` pixels per point, so 1.0 means
"1.5× fit-to-width". On a 420 dpi phone, about 2.2 gives text close to its printed size.
`--quality` below 1 renders smaller and lets k2pdfopt upscale: faster, a little softer.
