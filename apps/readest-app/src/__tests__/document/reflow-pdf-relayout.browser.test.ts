import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BookDoc } from '@/libs/document';
import { expectedColumnWidth, getReflowParams, makeReflowedPDF } from '@/libs/reflowPDF';
import type { ReflowParams, ReflowSettings } from '@/libs/reflowPDF';
import type { Renderer } from '@/types/view';

// A reflowed PDF's pages are images, so a change of the reader's settings or of
// the column's width reflows them again and swaps them on the page being read.

const settings: ReflowSettings = {
  defaultFontSize: 16,
  lineHeight: 1.4,
  fullJustification: true,
  useBookLayout: false,
};

const PAGES = 4;

// Stands in for the Rust side: 200 lines' worth of text per page, which takes
// more room as the text grows or the column narrows, cut into 400px strips.
const layOut = (page: number, { width, textScale, lineHeight }: ReflowParams) => {
  const height = Math.round((6e6 * textScale ** 2 * (lineHeight ?? 1.4)) / width);
  const count = Math.ceil(height / 400);
  return {
    key: `${page}`,
    width,
    heights: Array.from({ length: count }, (_, i) => Math.min(400, height - i * 400)),
    starts: Array.from({ length: count }, (_, i) => (i * 400) / height),
  };
};

describe('relayout of a reflowed PDF (browser)', () => {
  let renderer: Renderer;
  let calls: (ReflowParams & { page: number })[] = [];

  beforeAll(async () => {
    await import('foliate-js/paginator.js');
  }, 30000);

  afterEach(() => {
    renderer.destroy();
    renderer.remove();
  });

  const open = async (attributes: Record<string, string> = {}, size = [400, 800]) => {
    calls = [];
    const invoke = async (_: string, args: Record<string, unknown>) => {
      const call = args as unknown as ReflowParams & { page: number };
      calls.push(call);
      return layOut(call.page, call);
    };
    const pdf = {
      metadata: { title: 'Paper' },
      dir: 'ltr',
      sections: Array.from({ length: PAGES }, (_, i) => ({ id: i, size: 1000 })),
    } as unknown as BookDoc;
    const book = await makeReflowedPDF(pdf, '/p.pdf', getReflowParams(settings), invoke as never, {
      light: '#000000',
      dark: '#ffffff',
    });
    renderer = document.createElement('foliate-paginator') as unknown as Renderer;
    Object.assign((renderer as unknown as HTMLElement).style, {
      display: 'block',
      width: `${size[0]}px`,
      height: `${size[1]}px`,
    });
    document.body.append(renderer as unknown as HTMLElement);
    const all = {
      'margin-left': '16px',
      'margin-right': '16px',
      'margin-top': '20px',
      'margin-bottom': '20px',
      gap: '5%',
      'max-inline-size': '720px',
      'max-column-count': '2',
      ...attributes,
    };
    for (const [name, value] of Object.entries(all)) renderer.setAttribute(name, value);
    await renderer.open(book);
    let current = settings;
    const relayout = (next: Partial<ReflowSettings> = {}) => {
      current = { ...current, ...next };
      return book.relayout!(renderer, current);
    };
    // As FoliateViewer does.
    renderer.addEventListener('stabilized', () => void relayout());
    await relayout();
    return { relayout };
  };

  const strips = (doc: Document) => Array.from(doc.querySelectorAll<HTMLElement>('.strip'));

  // The section and the place in it at the top of the screen. Scrolled, the
  // paginator puts an anchor below the top margin (20px).
  const place = () => {
    const topEdge = renderer.getAttribute('flow') === 'scrolled' ? 24 : 1;
    const host = renderer.getBoundingClientRect();
    for (const { doc, index } of renderer.getContents()) {
      const frame = doc.defaultView!.frameElement!.getBoundingClientRect();
      for (const strip of strips(doc)) {
        const r = strip.getBoundingClientRect();
        if (
          frame.left + r.right > host.left + 1 &&
          frame.left + r.left < host.right - 1 &&
          frame.top + r.bottom > host.top + topEdge &&
          frame.top + r.top < host.bottom - 1
        )
          return { index, start: Number(strip.dataset['start']), strip };
      }
    }
    return null;
  };

  const columnWidth = () =>
    strips(renderer.getContents()[0]!.doc)[0]!.getBoundingClientRect().width;

  const layouts = () =>
    new Set(renderer.getContents().map(({ doc }) => doc.body.dataset['reflow']));

  const settle = () => new Promise((resolve) => setTimeout(resolve, 600));

  it.each([
    ['a phone', {}, [400, 800]],
    ['wide margins', { gap: '20%', 'margin-left': '40px' }, [400, 800]],
    ['a spread', {}, [1200, 800]],
    ['a spread capped by the column width', { 'max-inline-size': '400px' }, [1400, 800]],
    ['one capped column', { 'max-column-count': '1', 'max-inline-size': '400px' }, [900, 800]],
    ['scrolled', { flow: 'scrolled' }, [400, 800]],
    ['scrolled, capped', { flow: 'scrolled', 'max-inline-size': '500px' }, [1000, 800]],
  ] as const)('knows the column width before the layout: %s', async (_, attributes, size) => {
    await open(attributes, [...size]);
    await renderer.goTo({ index: 1 });
    await settle();
    expect(Math.abs(expectedColumnWidth(renderer as never) - columnWidth())).toBeLessThan(2);
    // So no page is reflowed twice.
    const widths = calls.slice(1).map(({ width }) => width);
    expect(new Set(widths).size, `widths ${widths}`).toBe(1);
  });

  it.each([
    ['paginated', {}],
    ['scrolled', { flow: 'scrolled' }],
  ])('reflows every loaded page and keeps the place: %s', async (_, attributes) => {
    const { relayout } = await open(attributes as Record<string, string>);
    await renderer.goTo({ index: 1 });
    const target = strips(renderer.getContents().find((c) => c.index === 1)!.doc)[14]!;
    renderer.scrollToAnchor!(target);
    await settle();
    const before = place()!;
    expect(before.index).toBe(1);
    expect(before.start).toBeGreaterThan(0.2);

    for (const defaultFontSize of [18, 20, 24, 28, 24, 20, 18, 16]) {
      await relayout({ defaultFontSize });
      await settle();
      const now = place()!;
      expect(layouts().size, `at ${defaultFontSize}px`).toBe(1);
      expect(now.index, `at ${defaultFontSize}px`).toBe(1);
      // The text at the top before is on the screen now: the first strip shown
      // starts at most one screen before it.
      expect(now.start, `at ${defaultFontSize}px`).toBeLessThanOrEqual(before.start + 1e-6);
      expect(now.start, `at ${defaultFontSize}px`).toBeGreaterThan(before.start - 0.12);
    }
    expect(place()!.start, 'back at the first size').toBeCloseTo(before.start, 5);
  });

  it.each([1, 2, 3])('keeps a page of %i strips through a new layout', async (count) => {
    // Pages of `count` 400px strips (200 CSS pixels at this test's scale).
    await open({}, [400, 40 + 215 * count]);
    await renderer.goTo({ index: 1 });
    await settle();
    // Turning pages, the paginator holds on to what the page shows.
    for (let i = 0; i < 4; i++) await renderer.next();
    await settle();
    const before = place()!;
    expect(before).toMatchObject({ index: 1 });
    expect(before.start).toBeGreaterThan(0.2);
    // Any attribute lays the pages out again, with nothing to reflow.
    renderer.setAttribute('margin-bottom', '21px');
    await settle();
    expect(place()).toMatchObject({ index: 1, start: before.start });
  });

  it('does not measure the column on a page still loading', async () => {
    const { relayout } = await open();
    await renderer.goTo({ index: 1 });
    await settle();
    const [first] = renderer.getContents();
    const { style } = first!.doc.documentElement;
    const available = style.getPropertyValue('--available-width');
    style.removeProperty('--available-width');
    first!.doc.body.style.width = '390px';
    calls = [];
    await relayout();
    style.setProperty('--available-width', available);
    expect(calls).toHaveLength(0);
  });

  it('wraps the text to the column when the margins change', async () => {
    await open();
    await renderer.goTo({ index: 0 });
    await settle();
    const width = columnWidth();
    calls = [];
    renderer.setAttribute('gap', '25%');
    await settle();
    expect(columnWidth()).toBeLessThan(width - 40);
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls)
      expect(call.width).toBeCloseTo(columnWidth() * window.devicePixelRatio, -1);
  });

  it('passes on the line spacing and the justification', async () => {
    const { relayout } = await open();
    await renderer.goTo({ index: 0 });
    await settle();
    calls = [];
    await relayout({ lineHeight: 2, fullJustification: false });
    expect(calls[0]).toMatchObject({ page: 0, lineHeight: 2, justify: false });
  });

  it('reflows once for a run of quick changes, and not at all without one', async () => {
    const { relayout } = await open();
    await renderer.goTo({ index: 0 });
    await settle();
    calls = [];
    await relayout();
    expect(calls).toHaveLength(0);
    void relayout({ defaultFontSize: 17 });
    void relayout({ defaultFontSize: 18 });
    await relayout({ defaultFontSize: 19 });
    await vi.waitFor(() => expect(layouts().size).toBe(1));
    expect(new Set(calls.map(({ textScale }) => textScale))).toEqual(new Set([19 / 20]));
  });

  it('lets the reader page through the new layout', async () => {
    const { relayout } = await open();
    await renderer.goTo({ index: 0 });
    await settle();
    await relayout({ defaultFontSize: 24 });
    await settle();
    const seen = [place()!];
    for (let i = 0; i < 60 && seen.at(-1)!.index === 0; i++) {
      await renderer.next();
      seen.push(place()!);
    }
    expect(seen.at(-1)!.index).toBe(1);
    const starts = seen.slice(0, -1).map(({ start }) => start);
    expect(starts).toEqual([...new Set(starts)].sort((a, b) => a - b));
    expect(starts.at(-1)).toBeGreaterThan(0.9);
  });
});
