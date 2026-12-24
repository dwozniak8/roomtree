import { expect, test } from 'vitest';
import { displayedType, matchesTag, parseRange } from '../src/serving.js';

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
