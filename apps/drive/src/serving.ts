import type { ByteRange } from './storage.js';

// A file can be a page with a script, written by one user and opened by another. Only types that a
// browser never runs are displayed. Do not add HTML, SVG, XML or PDF.
const DISPLAYED = new Map(
  [
    ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'],
    ['audio/aac', 'audio/flac', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm'],
    ['video/mp4', 'video/ogg', 'video/quicktime', 'video/webm'],
  ]
    .flat()
    .map((type) => [type, type]),
).set('text/plain', 'text/plain; charset=utf-8');

/** The `Content-Type` for displaying a file of the claimed type, or null when that is not safe. */
export function displayedType(claimed: string): string | null {
  const type = claimed.split(';')[0]?.trim().toLowerCase() ?? '';
  return DISPLAYED.get(type) ?? null;
}

export function contentDisposition(kind: 'attachment' | 'inline', name: string): string {
  // `%` too, because some browsers decode it here.
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * The part of a file of `size` bytes that a `Range` header asks for. Undefined means the whole
 * file: without the header, and also for several ranges or a malformed one, as RFC 9110 allows.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | 'invalid' | undefined {
  const [, first, last] = header?.match(/^bytes=(\d*)-(\d*)$/i) ?? [];
  if (first === undefined || last === undefined || !(first || last)) return undefined;
  if (first && last && Number(first) > Number(last)) return undefined;
  const start = first ? Number(first) : Math.max(size - Number(last), 0);
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return start < size ? { start, end } : 'invalid';
}

/** Whether an `If-None-Match` header names the tag. */
export function matchesTag(header: string | undefined, tag: string): boolean {
  const tags = header?.split(',').map((item) => item.trim().replace(/^W\//, '')) ?? [];
  return tags.includes(tag) || tags.includes('*');
}
