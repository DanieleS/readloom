import type { BookDoc, SectionItem } from '@/libs/document';
import { CFI } from '@/libs/document';
import { getOSPlatform } from '@/utils/misc';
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

// Each strip is a block painted in the text colour through the strip, whose
// ink is opaque and ground transparent: the text takes the theme's colours,
// and the reader's image rules (size caps, filters, dark-mode inversion) don't
// apply to it.
export const pageXHTML = (page: ReflowedPageInfo, os?: OsPlatform): string =>
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  `<html xmlns="${XHTML_NS}"><head><meta charset="utf-8"/><style>` +
  'body { margin: 0; padding: 0; } ' +
  '.strip { display: block; width: 100%; margin: 0; break-inside: avoid; ' +
  'background-color: currentColor; ' +
  '-webkit-mask-size: 100% 100%; mask-size: 100% 100%; ' +
  '-webkit-mask-repeat: no-repeat; mask-repeat: no-repeat; }' +
  '</style></head><body>' +
  page.heights
    .map((h, i) => {
      const url = stripURL(page.key, i, os).replaceAll('&', '&amp;');
      return `<div class="strip" style="aspect-ratio: ${page.width} / ${h}; -webkit-mask-image: url('${url}'); mask-image: url('${url}')"></div>`;
    })
    .join('') +
  '</body></html>';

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
): Promise<BookDoc> {
  const call: Invoke = invoke ?? (await import('@tauri-apps/api/core')).invoke;
  const reflow = (page: number) =>
    call<ReflowedPageInfo>('reflow_pdf_page', { path, page, ...params });

  await reflow(0);

  const urls = new Map<number, string>();
  const sections: ReflowSection[] = pdf.sections.map((_, index) => {
    const loadContent = async () => {
      const xhtml = pageXHTML(await reflow(index));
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
