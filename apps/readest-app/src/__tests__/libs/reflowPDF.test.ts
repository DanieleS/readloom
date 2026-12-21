import { describe, expect, it, vi } from 'vitest';
import type { BookDoc } from '@/libs/document';
import {
  getReflowParams,
  makeReflowedPDF,
  pageXHTML,
  stripURL,
  type ReflowParams,
} from '@/libs/reflowPDF';

const params: ReflowParams = { width: 1080, height: 2340, dpi: 420, textScale: 1, quality: 0.7 };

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

const page = (key: string) => ({ key, width: 1080, heights: [500, 480, 120] });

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
  it('draws each strip, in order, as a block masked by the strip in the text colour', () => {
    const doc = new DOMParser().parseFromString(
      pageXHTML(page('k1'), 'android'),
      'application/xhtml+xml',
    );
    expect(doc.querySelector('parsererror')).toBeNull();
    // No <img>: the reader restyles images (size caps, filters, dark-mode inversion).
    expect(doc.querySelector('img')).toBeNull();
    const strips = Array.from(doc.querySelectorAll('div.strip'));
    expect(strips.map((d) => d.getAttribute('style'))).toEqual([
      "aspect-ratio: 1080 / 500; -webkit-mask-image: url('http://reflowpdf.localhost/?key=k1&strip=0'); mask-image: url('http://reflowpdf.localhost/?key=k1&strip=0')",
      "aspect-ratio: 1080 / 480; -webkit-mask-image: url('http://reflowpdf.localhost/?key=k1&strip=1'); mask-image: url('http://reflowpdf.localhost/?key=k1&strip=1')",
      "aspect-ratio: 1080 / 120; -webkit-mask-image: url('http://reflowpdf.localhost/?key=k1&strip=2'); mask-image: url('http://reflowpdf.localhost/?key=k1&strip=2')",
    ]);
    const css = doc.querySelector('style')?.textContent ?? '';
    expect(css).toContain('background-color: currentColor');
    expect(css).toContain('break-inside: avoid');
  });
});

describe('getReflowParams', () => {
  it('sizes the text from the font size setting, 20px being the printed size', () => {
    expect(getReflowParams(16).textScale).toBe(0.8);
    expect(getReflowParams(20).textScale).toBe(1);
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
    });

    const section = book.sections[1] as unknown as { loadContent: () => Promise<string> };
    const xhtml = await section.loadContent();
    expect(xhtml).toContain('key=p1&amp;strip=0');
    // The next page is prefetched.
    expect(invoke).toHaveBeenCalledWith('reflow_pdf_page', expect.objectContaining({ page: 2 }));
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
