import type { BookDoc, SectionItem } from '@/libs/document';
import { CFI } from '@/libs/document';
import { getOSPlatform } from '@/utils/misc';
import { getThemeCode } from '@/utils/style';
import type { OsPlatform } from '@/types/system';

// Readloom's PDF reflow: each PDF page becomes a reflowable section made of
// image strips. The pages are rendered with pdfium and reflowed with k2pdfopt
// in Rust (src-tauri/src/reflow_pdf.rs); the strips are cut between text lines,
// so the paginator never splits a line across two screens. The PDF's own book
// (pdf.js) still provides the metadata, TOC, page labels and cover.

const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const SCHEME = 'reflowpdf';

export interface ReflowParams {
  /** Column size in device pixels and the screen's dpi. */
  width: number;
  height: number;
  dpi: number;
  /** Text size relative to its printed size. */
  textScale: number;
  /** Source render quality: below 1 is faster and a little softer. */
  quality: number;
}

interface ReflowedPageInfo {
  key: string;
  width: number;
  heights: number[];
}

type Invoke = <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;

type ReflowSection = SectionItem & {
  load: () => Promise<string>;
  loadContent: () => Promise<string>;
  unload: () => void;
};

/** The font size at which reflowed text keeps its printed size. */
const PRINTED_FONT_SIZE = 20;

export const getReflowParams = (fontSize = 16): ReflowParams => {
  const dpr = window.devicePixelRatio || 1;
  // A CSS pixel is 1/160 in on Android and 1/96 in on desktops.
  const cssDpi = ['android', 'ios'].includes(getOSPlatform()) ? 160 : 96;
  return {
    width: Math.round(window.innerWidth * dpr),
    height: Math.round(window.innerHeight * dpr),
    dpi: Math.round(cssDpi * dpr),
    textScale: fontSize / PRINTED_FONT_SIZE,
    quality: 0.7,
  };
};

// Tauri serves custom schemes as http://<scheme>.localhost on Android and
// Windows, and as <scheme>://localhost elsewhere.
export const stripURL = (key: string, strip: number, os: OsPlatform = getOSPlatform()): string =>
  `${['android', 'windows'].includes(os) ? `http://${SCHEME}.localhost` : `${SCHEME}://localhost`}/?key=${key}&strip=${strip}`;

/** The text colour of the strips, for light and dark theme modes. */
export interface Inks {
  light: string;
  dark: string;
}

/** The current theme's text colour; the other mode keeps the default theme's. */
export const getInks = (): Inks => {
  const { fg, isDarkMode } = getThemeCode();
  return isDarkMode ? { light: '#171717', dark: fg } : { light: fg, dark: '#e0e0e0' };
};

// Each strip is a block showing a PNG of its text in the theme's text colour
// on a transparent ground (Rust tints it on request). No <img>, which the
// reader restyles (size caps, filters, dark-mode inversion), and no CSS mask,
// which is lost when the page is captured for the page-turn animation.
export const pageXHTML = (page: ReflowedPageInfo, inks: Inks, os?: OsPlatform): string => {
  const url = (strip: number, ink: string) =>
    `url('${stripURL(page.key, strip, os)}&ink=${ink.replace('#', '').toLowerCase()}')`.replaceAll(
      '&',
      '&amp;',
    );
  return (
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    `<html xmlns="${XHTML_NS}"><head><meta charset="utf-8"/><style>` +
    'body { margin: 0; padding: 0; } ' +
    '.strip { display: block; width: 100%; margin: 0; break-inside: avoid; ' +
    'background-image: var(--light); background-size: 100% 100%; background-repeat: no-repeat; } ' +
    'body.theme-dark .strip { background-image: var(--dark); }' +
    '</style></head><body>' +
    page.heights
      .map(
        (h, i) =>
          `<div class="strip" style="aspect-ratio: ${page.width} / ${h}; --light: ${url(i, inks.light)}; --dark: ${url(i, inks.dark)}"></div>`,
      )
      .join('') +
    '</body></html>'
  );
};

/**
 * Turns `pdf`, the PDF's pdf.js book, into a reflowed one. Rejects when the
 * first page can't be reflowed (pdfium missing, unreadable file), so the
 * caller can keep the PDF as it is.
 */
export async function makeReflowedPDF(
  pdf: BookDoc,
  path: string,
  params: ReflowParams = getReflowParams(),
  invoke?: Invoke,
  inks: Inks = getInks(),
): Promise<BookDoc> {
  const call: Invoke = invoke ?? (await import('@tauri-apps/api/core')).invoke;
  const reflow = (page: number) =>
    call<ReflowedPageInfo>('reflow_pdf_page', { path, page, ...params });

  await reflow(0);

  const urls = new Map<number, string>();
  const sections: ReflowSection[] = pdf.sections.map((_, index) => {
    const loadContent = async () => {
      const xhtml = pageXHTML(await reflow(index), inks);
      // Get the next page ready while this one is read.
      if (index + 1 < pdf.sections.length) reflow(index + 1).catch(() => {});
      return xhtml;
    };
    return {
      id: String(index),
      cfi: CFI.fake.fromIndex(index),
      size: 1000,
      linear: 'yes',
      load: async () => {
        if (!urls.has(index)) {
          const blob = new Blob([await loadContent()], { type: 'application/xhtml+xml' });
          urls.set(index, URL.createObjectURL(blob));
        }
        return urls.get(index)!;
      },
      loadContent,
      unload: () => {
        const url = urls.get(index);
        if (url) URL.revokeObjectURL(url);
        urls.delete(index);
      },
      // No text yet: the strips are images.
      createDocument: async () =>
        new DOMParser().parseFromString(
          `<html xmlns="${XHTML_NS}"><body></body></html>`,
          'application/xhtml+xml',
        ),
    };
  });

  return { ...pdf, rendition: { layout: 'reflowable' }, sections };
}
