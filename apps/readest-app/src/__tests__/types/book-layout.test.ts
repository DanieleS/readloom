import { describe, expect, it } from 'vitest';
import { isFixedLayoutBook } from '@/types/book';

describe('isFixedLayoutBook', () => {
  it('treats PDFs and comics as fixed layout', () => {
    expect(isFixedLayoutBook('PDF', 'pre-paginated')).toBe(true);
    expect(isFixedLayoutBook('CBZ', undefined)).toBe(true);
  });
  it('treats a reflowed PDF as reflowable', () => {
    expect(isFixedLayoutBook('PDF', 'reflowable')).toBe(false);
  });
  it('follows the rendition for other formats', () => {
    expect(isFixedLayoutBook('EPUB', 'pre-paginated')).toBe(true);
    expect(isFixedLayoutBook('EPUB', 'reflowable')).toBe(false);
  });
});
