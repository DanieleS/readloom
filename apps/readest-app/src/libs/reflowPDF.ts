import type { BookDoc, SectionItem } from '@/libs/document';
import { CFI } from '@/libs/document';
import { getOSPlatform } from '@/utils/misc';
import { getThemeCode } from '@/utils/style';
import type { ViewSettings } from '@/types/book';
import type { OsPlatform } from '@/types/system';
import type { Renderer } from '@/types/view';

// Readloom's PDF reflow: each PDF page becomes a reflowable section made of
// image strips. The pages are rendered with pdfium and reflowed with k2pdfopt
// in Rust (src-tauri/src/reflow_pdf.rs); the strips are cut between text lines,
// so the paginator never splits a line across two screens. The PDF's own book
// (pdf.js) still provides the metadata, TOC, page labels and cover.
//
// CSS can't restyle images, so when the reader's settings or the column's width
// change, `relayout` reflows the loaded pages again and swaps their strips.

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
  /** Line height as in CSS; null keeps the PDF's own spacing. */
  lineHeight: number | null;
  /** Justify or left-align the text; null keeps the PDF's own alignment. */
  justify: boolean | null;
}

/** The reader's settings a reflowed page follows, besides its column's width. */
export type ReflowSettings = Pick<
  ViewSettings,
  'defaultFontSize' | 'lineHeight' | 'fullJustification' | 'useBookLayout'
>;

interface ReflowedPageInfo {
  key: string;
  width: number;
  heights: number[];
  /** How much of the page's content comes before each strip, 0..1. */
  starts: number[];
}

type Invoke = <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;

type ReflowSection = SectionItem & {
  load: () => Promise<string>;
  loadContent: () => Promise<string>;
  unload: () => void;
};

/** The font size at which reflowed text keeps its printed size. */
const PRINTED_FONT_SIZE = 20;

/** `columnWidth` in CSS pixels. */
export const getReflowParams = (
  settings: ReflowSettings,
  columnWidth = window.innerWidth,
): ReflowParams => {
  const dpr = window.devicePixelRatio || 1;
  // A CSS pixel is 1/160 in on Android and 1/96 in on desktops.
  const cssDpi = ['android', 'ios'].includes(getOSPlatform()) ? 160 : 96;
  return {
    width: Math.round(columnWidth * dpr),
    height: Math.round(window.innerHeight * dpr),
    dpi: Math.round(cssDpi * dpr),
    textScale: settings.defaultFontSize / PRINTED_FONT_SIZE,
    quality: 0.7,
    // Use Book Layout leaves the paragraphs as the book has them.
    lineHeight: settings.useBookLayout ? null : settings.lineHeight,
    justify: settings.useBookLayout ? null : settings.fullJustification,
  };
};

/**
 * The width the paginator will give a column of text, in CSS pixels, from its
 * attributes: pages are reflowed to it before the paginator has laid any out.
 * Mirrors foliate-js/paginator.js (`#top`'s grid, `#beforeRender`, `columnize`
 * and `scrolled`), without its `column-gap` override: a page laid out at
 * another width is reflowed again.
 */
export const expectedColumnWidth = (
  renderer: Pick<Element, 'getBoundingClientRect' | 'getAttribute'>,
): number => {
  const attr = (name: string, fallback: number) => {
    const value = parseFloat(renderer.getAttribute(name) ?? '');
    return Number.isFinite(value) ? value : fallback;
  };
  const { width } = renderer.getBoundingClientRect();
  const scrolled = renderer.getAttribute('flow') === 'scrolled';
  const margins = attr('margin-left', 48) + attr('margin-right', 48);
  const maxInlineSize = attr('max-inline-size', 720);
  const maxColumns = attr('max-column-count', 2);
  const gap = attr('gap', 7) / 100;
  const columns = scrolled
    ? 1
    : Math.min(maxColumns, Math.ceil(Math.floor(width) / Math.floor(maxInlineSize)));
  const container = Math.min(
    width - ((columns - 1) * (margins + 2 * gap * width)) / 4,
    margins + Math.max(0, maxInlineSize * maxColumns - gap * width),
  );
  const innerGap = (gap / (1 - gap)) * container;
  if (columns > 1) return container / columns - margins / 4 - innerGap / 2;
  const column = container - margins / 2 - innerGap;
  return scrolled ? Math.min(column, maxInlineSize) : column;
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

const inkedStripURL = (key: string, strip: number, ink: string, os?: OsPlatform) =>
  `${stripURL(key, strip, os)}&ink=${ink.replace('#', '').toLowerCase()}`;

/** Names the layout a section's strips were made for. */
const paramsKey = (params: ReflowParams) => Object.values(params).join(' ');

// Each strip is a block showing a PNG of its text in the theme's text colour
// on a transparent ground (Rust tints it on request). No <img>, which the
// reader restyles (size caps, filters, dark-mode inversion), and no CSS mask,
// which is lost when the page is captured for the page-turn animation.
//
// The two thin <i> give the paginator something to hold on to. It keeps the
// reading position as a range from the first visible element to the last, and
// such a range over one or two childless strips has no client rects: it then
// went back to the section's start on any new layout or reopening.
const stripsHTML = (page: ReflowedPageInfo, inks: Inks, os?: OsPlatform): string => {
  const url = (strip: number, ink: string) =>
    `url('${inkedStripURL(page.key, strip, ink, os)}')`.replaceAll('&', '&amp;');
  return page.heights
    .map(
      (h, i) =>
        `<div class="strip" data-start="${page.starts[i]}" style="aspect-ratio: ${page.width} / ${h}; --light: ${url(i, inks.light)}; --dark: ${url(i, inks.dark)}"><i></i><i></i></div>`,
    )
    .join('');
};

export const pageXHTML = (
  page: ReflowedPageInfo,
  inks: Inks,
  params: ReflowParams,
  os?: OsPlatform,
): string =>
  '<?xml version="1.0" encoding="utf-8"?>\n' +
  `<html xmlns="${XHTML_NS}"><head><meta charset="utf-8"/><style>` +
  'body { margin: 0; padding: 0; } ' +
  '.strip { display: block; width: 100%; margin: 0; break-inside: avoid; ' +
  'background-image: var(--light); background-size: 100% 100%; background-repeat: no-repeat; } ' +
  'body.theme-dark .strip { background-image: var(--dark); } ' +
  '.strip > i { display: block; height: 1px; }' +
  `</style></head><body data-reflow="${paramsKey(params)}">` +
  stripsHTML(page, inks, os) +
  '</body></html>';

const getStrips = (doc: Document) => Array.from(doc.querySelectorAll<HTMLElement>('.strip'));

/** Whether the paginator has laid `doc` out: before that its width is the page's. */
const isLaidOut = (doc: Document) =>
  !!doc.documentElement.style.getPropertyValue('--available-width');

const startOf = (strip: HTMLElement) => Number(strip.dataset['start']);

/** The first strip of `doc` on the screen, where the paginator puts an anchor. */
const firstVisibleStrip = (renderer: Renderer, doc: Document): HTMLElement | undefined => {
  const frame = doc.defaultView?.frameElement?.getBoundingClientRect();
  if (!frame) return undefined;
  const host = renderer.getBoundingClientRect();
  // Scrolled, an anchor goes below the top margin (`#scrollToRect`).
  const topEdge =
    renderer.getAttribute('flow') === 'scrolled'
      ? (parseFloat(renderer.getAttribute('margin-top') ?? '') || 0) + 4
      : 1;
  return getStrips(doc).find((strip) => {
    const { left, right, top, bottom } = strip.getBoundingClientRect();
    return (
      frame.left + right > host.left + 1 &&
      frame.left + left < host.right - 1 &&
      frame.top + bottom > host.top + topEdge &&
      frame.top + top < host.bottom - 1
    );
  });
};

// The new strips go in before the old ones come out: the paginator measures a
// section with a live range over its body, which must not collapse.
const replaceStrips = (doc: Document, html: string) => {
  const old = getStrips(doc);
  old[0]?.insertAdjacentHTML('beforebegin', html);
  old.forEach((strip) => strip.remove());
};

/** Longest wait for the strips' images before showing the page without them. */
const PRELOAD_TIMEOUT_MS = 2000;

/** Fetches a page's strips, so that they don't blink in one by one. */
const preloadStrips = (doc: Document, page: ReflowedPageInfo, inks: Inks) => {
  const ink = doc.body.classList.contains('theme-dark') ? inks.dark : inks.light;
  const loaded = page.heights.map((_, i) => {
    const img = doc.createElement('img');
    img.src = inkedStripURL(page.key, i, ink);
    return img.decode().catch(() => {});
  });
  const timeout = new Promise((resolve) => setTimeout(resolve, PRELOAD_TIMEOUT_MS));
  return Promise.race([Promise.all(loaded), timeout]);
};

/** A setting is often changed in quick steps: reflow once they stop. */
const RELAYOUT_DELAY_MS = 150;

interface RelayoutState {
  /** The layout being applied. */
  key?: string;
  /** The place the last relayout kept, and the strip that showed it. */
  held?: { place: number; strip: HTMLElement };
}

/**
 * Turns `pdf`, the PDF's pdf.js book, into a reflowed one. Rejects when the
 * first page can't be reflowed (pdfium missing, unreadable file), so the
 * caller can keep the PDF as it is.
 */
export async function makeReflowedPDF(
  pdf: BookDoc,
  path: string,
  params: ReflowParams,
  invoke?: Invoke,
  inks: Inks = getInks(),
): Promise<BookDoc> {
  const call: Invoke = invoke ?? (await import('@tauri-apps/api/core')).invoke;
  // A page is asked for again while it is being reflowed (prefetched, then
  // loaded): wait for that one instead of reflowing it twice.
  const pending = new Map<string, Promise<ReflowedPageInfo>>();
  const reflow = (page: number, params: ReflowParams) => {
    const key = `${page} ${paramsKey(params)}`;
    let result = pending.get(key);
    if (!result) {
      result = call<ReflowedPageInfo>('reflow_pdf_page', { path, page, ...params }).finally(() =>
        pending.delete(key),
      );
      pending.set(key, result);
    }
    return result;
  };

  // Only finds out whether reflow works, so a coarse one does: the column's
  // width isn't known yet, and the book often opens on another page.
  await reflow(0, { ...params, quality: 0.3 });

  let current = params;
  const urls = new Map<number, string>();
  const revoke = (index: number) => {
    const url = urls.get(index);
    if (url) URL.revokeObjectURL(url);
    urls.delete(index);
  };
  const sections: ReflowSection[] = pdf.sections.map((_, index) => {
    const loadContent = async () => {
      let params: ReflowParams;
      let page: ReflowedPageInfo;
      do {
        params = current;
        page = await reflow(index, params);
        // The settings can change meanwhile.
      } while (params !== current);
      // Get the next page ready while this one is read.
      if (index + 1 < pdf.sections.length) reflow(index + 1, params).catch(() => {});
      return pageXHTML(page, inks, params);
    };
    return {
      id: String(index),
      cfi: CFI.fake.fromIndex(index),
      size: 1000,
      linear: 'yes',
      load: async () => {
        const blob = new Blob([await loadContent()], { type: 'application/xhtml+xml' });
        revoke(index);
        const url = URL.createObjectURL(blob);
        urls.set(index, url);
        return url;
      },
      loadContent,
      unload: () => revoke(index),
      // No text yet: the strips are images.
      createDocument: async () =>
        new DOMParser().parseFromString(
          `<html xmlns="${XHTML_NS}"><body></body></html>`,
          'application/xhtml+xml',
        ),
    };
  });

  const states = new WeakMap<Renderer, RelayoutState>();

  const relayout = async (renderer: Renderer, settings: ReflowSettings) => {
    const contents = () => renderer.getContents().filter(({ doc }) => doc.body?.dataset['reflow']);
    const measured = contents()
      .filter(({ doc }) => isLaidOut(doc))
      .map(({ doc }) => getStrips(doc)[0]?.getBoundingClientRect().width)
      .find((width) => width);
    let next = getReflowParams(settings, measured ?? expectedColumnWidth(renderer));
    // The strips scale to the column, so a pixel of rounding is no new layout;
    // nor is a new height alone (the keyboard, the system bars).
    if (Math.abs(next.width - current.width) <= 2) {
      next = { ...next, width: current.width, height: current.height };
    }
    const key = paramsKey(next);
    if (key !== paramsKey(current)) current = next;

    const state = states.get(renderer) ?? {};
    states.set(renderer, state);
    // Under way already: `render()` below reports a new layout too.
    if (state.key === key) return;
    state.key = key;
    const isStale = () => state.key !== key;
    const outdated = () => contents().filter(({ doc }) => doc.body.dataset['reflow'] !== key);
    if (outdated().length) await new Promise((resolve) => setTimeout(resolve, RELAYOUT_DELAY_MS));

    while (!isStale()) {
      const left = outdated();
      // The page being read comes first.
      const content = left.find(({ doc }) => firstVisibleStrip(renderer, doc)) ?? left[0];
      if (!content) break;
      const { doc, index = 0 } = content;
      const page = await reflow(index, next).catch((e: unknown) => {
        console.warn(`Failed to reflow page ${index} again`, e);
        return null;
      });
      if (page && firstVisibleStrip(renderer, doc)) await preloadStrips(doc, page, inks);
      if (isStale()) return;
      // A page that can't be reflowed again keeps its strips.
      doc.body.dataset['reflow'] = key;
      if (!page || !doc.defaultView) continue;

      // Keep the place at the top of the screen, whichever section it is in. If
      // the reader hasn't moved since the last relayout, that is the place it
      // kept: going through several sizes must not drift.
      const reading = contents()
        .map(({ doc }) => ({ doc, strip: firstVisibleStrip(renderer, doc) }))
        .find(({ strip }) => strip);
      const place =
        state.held && state.held.strip === reading?.strip
          ? state.held.place
          : reading?.strip && startOf(reading.strip);
      replaceStrips(doc, stripsHTML(page, inks));
      renderer.render?.();
      if (!reading || place === undefined) continue;
      const target = getStrips(reading.doc)
        .filter((strip) => startOf(strip) <= place)
        .pop();
      if (!target) continue;
      renderer.scrollToAnchor?.(target);
      const strip = firstVisibleStrip(renderer, reading.doc);
      state.held = strip && { place, strip };
    }
    if (!isStale()) state.key = undefined;
  };

  return { ...pdf, rendition: { layout: 'reflowable' }, sections, relayout };
}
