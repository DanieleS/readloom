//! Compiles libk2pdfopt (KOReader's fork of k2pdfopt) and leptonica from the
//! vendored submodules into static libraries, plus `shim/k2shim.c`.
//!
//! Only the reflow path is built: no tesseract (OCR), no MuPDF/zlib/png (the
//! caller renders the page), so the same build works for Android, Apple and
//! desktop targets with nothing but a C compiler.

use std::path::{Path, PathBuf};

fn c_files(dir: &Path, skip: &[&str]) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .unwrap_or_else(|e| panic!("{}: {e} (run `git submodule update --init`)", dir.display()))
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "c"))
        .filter(|p| !skip.contains(&p.file_name().unwrap().to_str().unwrap()))
        .collect();
    files.sort();
    files
}

fn main() {
    let root = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let lept = root.join("vendor/leptonica/src");
    let k2 = root.join("vendor/libk2pdfopt");
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap();

    // leptonica's configure step generates endianness.h; write it ourselves.
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let gen = out.join("lept-include");
    std::fs::create_dir_all(&gen).unwrap();
    let endian = match std::env::var("CARGO_CFG_TARGET_ENDIAN").unwrap().as_str() {
        "big" => "L_BIG_ENDIAN",
        _ => "L_LITTLE_ENDIAN",
    };
    std::fs::write(
        gen.join("endianness.h"),
        format!(
            "#if !defined(L_BIG_ENDIAN) && !defined(L_LITTLE_ENDIAN)\n#define {endian}\n#endif\n"
        ),
    )
    .unwrap();

    // leptonica: every source file, with all image I/O libraries off.
    let mut b = cc::Build::new();
    b.files(c_files(&lept, &[]))
        .include(&gen)
        .include(&lept)
        .warnings(false)
        .opt_level(2);
    for lib in [
        "LIBJPEG",
        "LIBTIFF",
        "LIBPNG",
        "LIBZ",
        "LIBGIF",
        "LIBUNGIF",
        "LIBWEBP",
        "LIBWEBP_ANIM",
        "LIBJP2K",
    ] {
        b.define(&format!("HAVE_{lib}"), "0");
    }
    b.define("HAVE_FMEMOPEN", "0").define("HAVE_FSTATAT", "0");
    if target_os == "android" {
        b.define("ANDROID_BUILD", None);
    }
    b.compile("lept");

    // libk2pdfopt: the source list of lib/CMakeLists.txt minus the OCR files.
    let k2lib = [
        "lib/koptcrop.c",
        "lib/koptimize.c",
        "lib/koptreflow.c",
        "lib/setting.c",
        "k2pdfoptlib/bmpregion.c",
        "k2pdfoptlib/devprofile.c",
        "k2pdfoptlib/k2bmp.c",
        "k2pdfoptlib/k2file.c",
        "k2pdfoptlib/k2master.c",
        "k2pdfoptlib/k2mem.c",
        "k2pdfoptlib/k2ocr.c",
        "k2pdfoptlib/k2proc.c",
        "k2pdfoptlib/k2settings.c",
        "k2pdfoptlib/k2sys.c",
        "k2pdfoptlib/k2version.c",
        "k2pdfoptlib/pagelist.c",
        "k2pdfoptlib/pageregions.c",
        "k2pdfoptlib/textrows.c",
        "k2pdfoptlib/textwords.c",
        "k2pdfoptlib/wrapbmp.c",
        "willuslib/ansi.c",
        "willuslib/array.c",
        "willuslib/bmp.c",
        "willuslib/filelist.c",
        "willuslib/gslpolyfit.c",
        "willuslib/linux.c",
        "willuslib/math.c",
        "willuslib/mem.c",
        "willuslib/ocr.c",
        "willuslib/ocrwords.c",
        "willuslib/strbuf.c",
        "willuslib/string.c",
        "willuslib/token.c",
        "willuslib/wfile.c",
        "willuslib/willusversion.c",
        "willuslib/wleptonica.c",
        "willuslib/wsys.c",
    ];
    let mut b = cc::Build::new();
    for f in k2lib {
        b.file(k2.join(f));
    }
    b.file(root.join("shim/k2shim.c"))
        .include(k2.join("lib"))
        .include(k2.join("k2pdfoptlib"))
        .include(k2.join("willuslib"))
        .include(&gen)
        .include(&lept)
        .include(root.join("shim"))
        .define("BUILDING_LIBK2PDFOPT", None)
        .define("NO_FILELIST", None)
        .warnings(false)
        .opt_level(2);
    b.compile("k2pdfopt");

    if target_os == "android" {
        println!("cargo:rustc-link-lib=log");
    }
    println!("cargo:rustc-link-lib=m");
    println!("cargo:rerun-if-changed=shim");
    println!("cargo:rerun-if-changed=build.rs");
}
