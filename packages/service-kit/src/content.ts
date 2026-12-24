/**
 * For every response with content that a person has uploaded or sent. Whatever the content is, the
 * browser takes the type we give it, and runs nothing if the content is opened as a page.
 */
export const CONTENT_HEADERS = {
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
  'referrer-policy': 'no-referrer',
};

/** The header that saves or displays content under its name, which can contain anything. */
export function contentDisposition(kind: 'attachment' | 'inline', name: string): string {
  // `%` too, because some browsers decode it here.
  const ascii = name.replace(/[^\x20-\x7e]|["\\%]/g, '_');
  const encoded = encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
