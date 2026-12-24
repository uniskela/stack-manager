import { describe, expect, it } from 'vitest';
import { safeNextPath } from '@/shared/navigation/safe-next-path';

const APP = 'https://stacks.example.test';

describe('safeNextPath', () => {
  it.each(['/', '/w/abc', '/w/abc/stacks?view=list&q=a%20b#top', '/w/abc?back=//other.example', '/a//b'])(
    'keeps %s',
    (path) => expect(safeNextPath(path)).toBe(path),
  );

  it.each([
    '//evil.example',
    '///evil.example',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r\n/evil.example',
    '/\t\\evil.example',
    '\t//evil.example',
    '/.//evil.example',
    '/./\\evil.example',
    '/..//evil.example',
    '/w/..//evil.example',
    '/%2e//evil.example',
    '//evil.example:99999',
    'https://evil.example',
    'javascript:alert(1)',
    'w/abc',
    '',
    undefined,
    [],
  ])('sends %j home', (value) => expect(safeNextPath(value)).toBe('/'));

  it('uses the first of repeated values', () => {
    expect(safeNextPath(['/w/abc', '//evil.example'])).toBe('/w/abc');
    expect(safeNextPath(['//evil.example', '/w/abc'])).toBe('/');
  });

  it('never leaves the app, whatever separators and dots start the value', () => {
    const parts = ['/', '\\', '\t', '\n', '\r', '.', '%2e', '%09', '%2f', '%5c', '@', ':', ' '];
    let values = [''];
    for (let length = 0; length < 3; length++) {
      values = values.flatMap((value) => parts.map((part) => value + part));
      for (const value of values) {
        const next = safeNextPath(`/${value}evil.example/x`);
        expect(new URL(next, APP).origin, JSON.stringify(value)).toBe(APP);
        // Using the result a second time must not change where it points.
        expect(safeNextPath(next)).toBe(next);
      }
    }
  });
});
