import { expect, test } from 'vitest';
import { contentDisposition, displayedType, matchesTag, parseRange } from '../src/serving.js';

test('only types that cannot run anything are displayed', () => {
  expect(displayedType('image/png')).toBe('image/png');
  expect(displayedType('IMAGE/JPEG; x=y')).toBe('image/jpeg');
  // The header is ours, so the claimed parameters never reach it.
  expect(displayedType('text/plain; charset=utf-7')).toBe('text/plain; charset=utf-8');
  expect(displayedType('video/mp4')).toBe('video/mp4');
  for (const type of [
    'text/html',
    'image/svg+xml',
    'application/pdf',
    'application/xhtml+xml',
    'text/xml',
    'text/javascript',
    'image/png, text/html',
    'constructor',
    '',
  ]) {
    expect(displayedType(type), type).toBeNull();
  }
});

test('a file name cannot break out of its header', () => {
  expect(contentDisposition('attachment', 'a.txt')).toBe(
    `attachment; filename="a.txt"; filename*=UTF-8''a.txt`,
  );
  expect(contentDisposition('inline', 'a"; b\\\r\nX: y')).toBe(
    `inline; filename="a_; b___X: y"; filename*=UTF-8''a%22%3B%20b%5C%0D%0AX%3A%20y`,
  );
  expect(contentDisposition('attachment', "zażółć (1)*'%41.txt")).toBe(
    `attachment; filename="za____ (1)*'_41.txt"; filename*=UTF-8''za%C5%BC%C3%B3%C5%82%C4%87%20%281%29%2A%27%2541.txt`,
  );
});

test('one range is understood, and anything else means the whole file', () => {
  expect(parseRange('bytes=0-0', 10)).toEqual({ start: 0, end: 0 });
  expect(parseRange('bytes=2-', 10)).toEqual({ start: 2, end: 9 });
  expect(parseRange('bytes=2-99', 10)).toEqual({ start: 2, end: 9 });
  expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
  expect(parseRange('bytes=-99', 10)).toEqual({ start: 0, end: 9 });
  for (const header of [
    undefined,
    'bytes=',
    'bytes=-',
    'bytes=5-2',
    'items=0-1',
    'bytes=0-1,3-4',
  ]) {
    expect(parseRange(header, 10), header).toBeUndefined();
  }
  for (const header of ['bytes=10-', 'bytes=10-20', 'bytes=-0']) {
    expect(parseRange(header, 10), header).toBe('invalid');
  }
  expect(parseRange('bytes=0-', 0)).toBe('invalid');
});

test('tags are compared as in If-None-Match', () => {
  expect(matchesTag('"a", W/"b"', '"b"')).toBe(true);
  expect(matchesTag('*', '"b"')).toBe(true);
  expect(matchesTag('"a"', '"b"')).toBe(false);
  expect(matchesTag(undefined, '"b"')).toBe(false);
});
