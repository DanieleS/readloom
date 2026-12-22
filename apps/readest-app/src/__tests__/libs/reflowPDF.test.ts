import { describe, expect, it, vi } from 'vitest';
import type { BookDoc } from '@/libs/document';
import {
  getReflowParams,
  makeReflowedPDF,
  pageXHTML,
  stripURL,
  type ReflowParams,
  type ReflowSettings,
} from '@/libs/reflowPDF';

const params: ReflowParams = {
  width: 1080,
  height: 2340,
  dpi: 420,
  textScale: 1,
  quality: 0.7,
  lineHeight: 1.4,
  justify: true,
};

const settings: ReflowSettings = {
  defaultFontSize: 16,
  lineHeight: 1.4,
  fullJustification: true,
  useBookLayout: false,
};

const pdfBook = (pages: number): BookDoc =>
  ({
    metadata: { title: 'Paper' },
    rendition: { layout: 'pre-paginated', viewport: { width: 612, height: 792 } },
    dir: 'ltr',
    toc: [{ label: 'Intro', href: '0' }],
    sections: Array.from({ length: pages }, (_, i) => ({ id: i, size: 1000 })),
    splitTOCHref: () => [],
    getCover: async () => null,
  }) as unknown as BookDoc;

const page = (key: string) => ({
  key,
  width: 1080,
  heights: [500, 480, 120],
  starts: [0, 0.5, 0.9],
});

describe('stripURL', () => {
  it('uses the http://<scheme>.localhost form on Android and Windows', () => {
    expect(stripURL('ab', 2, 'android')).toBe('http://reflowpdf.localhost/?key=ab&strip=2');
    expect(stripURL('ab', 0, 'windows')).toBe('http://reflowpdf.localhost/?key=ab&strip=0');
  });
  it('uses the <scheme>://localhost form elsewhere', () => {
    expect(stripURL('ab', 1, 'macos')).toBe('reflowpdf://localhost/?key=ab&strip=1');
  });
});

describe('pageXHTML', () => {
  it('draws each strip, in order, as a block with the strip in the ink of each theme mode', () => {
    const doc = new DOMParser().parseFromString(
      pageXHTML(page('k1'), { light: '#171717', dark: '#E0E0E0' }, params, 'android'),
      'application/xhtml+xml',
    );
    expect(doc.querySelector('parsererror')).toBeNull();
    // No <img>: the reader restyles images (size caps, filters, dark-mode inversion).
    expect(doc.querySelector('img')).toBeNull();
    const strips = Array.from(doc.querySelectorAll('div.strip'));
    const url = (i: number, ink: string) =>
      `url('http://reflowpdf.localhost/?key=k1&strip=${i}&ink=${ink}')`;
    expect(strips.map((d) => d.getAttribute('style'))).toEqual(
      [500, 480, 120].map(
        (h, i) =>
          `aspect-ratio: 1080 / ${h}; --light: ${url(i, '171717')}; --dark: ${url(i, 'e0e0e0')}`,
      ),
    );
    const css = doc.querySelector('style')?.textContent ?? '';
    expect(css).toContain('background-image: var(--light)');
    expect(css).toContain('body.theme-dark .strip { background-image: var(--dark)');
    expect(css).toContain('break-inside: avoid');
    // A CSS mask is lost when the page is captured for the page-turn animation.
    expect(css).not.toContain('mask');
  });
});

describe('getReflowParams', () => {
  it('sizes the text from the font size setting, 20px being the printed size', () => {
    expect(getReflowParams(settings).textScale).toBe(0.8);
    expect(getReflowParams({ ...settings, defaultFontSize: 20 }).textScale).toBe(1);
  });
  it('follows the line spacing, the justification and the column width', () => {
    const { width, lineHeight, justify } = getReflowParams(
      { ...settings, lineHeight: 1.8, fullJustification: false },
      300,
    );
    expect({ width, lineHeight, justify }).toEqual({
      width: 300 * window.devicePixelRatio,
      lineHeight: 1.8,
      justify: false,
    });
  });
  it("keeps the PDF's own spacing and alignment under Use Book Layout", () => {
    const { lineHeight, justify } = getReflowParams({ ...settings, useBookLayout: true });
    expect({ lineHeight, justify }).toEqual({ lineHeight: null, justify: null });
  });
});

describe('makeReflowedPDF', () => {
  it('keeps the PDF book and swaps its pages for reflowable sections', async () => {
    const invoke = vi.fn(async (_cmd: string, args: Record<string, unknown>) =>
      page(`p${args['page']}`),
    );
    const pdf = pdfBook(3);
    const book = await makeReflowedPDF(pdf, '/books/paper.pdf', params, invoke as never);

    expect(book.rendition.layout).toBe('reflowable');
    expect(book.toc).toBe(pdf.toc);
    expect(book.metadata).toBe(pdf.metadata);
    expect(book.sections).toHaveLength(3);
    // The first page is reflowed up front, to find out whether reflow works.
    expect(invoke).toHaveBeenCalledWith('reflow_pdf_page', {
      path: '/books/paper.pdf',
      page: 0,
      ...params,
      quality: 0.3,
    });

    const section = book.sections[1] as unknown as { loadContent: () => Promise<string> };
    const xhtml = await section.loadContent();
    expect(xhtml).toContain('key=p1&amp;strip=0');
    // The next page is prefetched.
    expect(invoke).toHaveBeenCalledWith('reflow_pdf_page', expect.objectContaining({ page: 2 }));
  });

  it('waits for a page being reflowed instead of asking for it twice', async () => {
    const invoke = vi.fn(async (_cmd: string, args: Record<string, unknown>) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return page(`p${args['page']}`);
    });
    const book = await makeReflowedPDF(pdfBook(3), '/p.pdf', params, invoke as never);
    const load = (i: number) =>
      (book.sections[i] as unknown as { loadContent: () => Promise<string> }).loadContent();
    await load(0);
    await load(1);
    expect(invoke.mock.calls.slice(1).map(([, a]) => a['page'])).toEqual([0, 1, 2]);
  });

  it('does not prefetch past the last page', async () => {
    const invoke = vi.fn(async (_cmd: string, args: Record<string, unknown>) =>
      page(`p${args['page']}`),
    );
    const book = await makeReflowedPDF(pdfBook(2), '/p.pdf', params, invoke as never);
    await (book.sections[1] as unknown as { loadContent: () => Promise<string> }).loadContent();
    expect(invoke.mock.calls.map(([, a]) => a['page'])).toEqual([0, 1]);
  });

  it('rejects when the first page cannot be reflowed', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('pdfium not available');
    });
    await expect(makeReflowedPDF(pdfBook(2), '/p.pdf', params, invoke as never)).rejects.toThrow(
      'pdfium not available',
    );
  });
});
