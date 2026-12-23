import { expect, test } from 'vitest';
import { createLinks } from '../src/links.js';

const fileId = '019b0000-0000-7000-8000-000000000000';
const links = createLinks('https://drive.example.com/', 'secret');
const expiresAt = new Date('2030-01-01T00:00:00Z');
const linkOf = (url: string) => url.slice(url.lastIndexOf('/') + 1);
const flip = (text: string, at: number) =>
  text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1);

test('a link carries who may load what, and until when', () => {
  for (const userId of ['ada', 'auth0|1.2/ż', 'x'.repeat(255), null]) {
    for (const kind of ['download', 'inline'] as const) {
      const claims = { fileId, userId, kind, expiresAt };
      const url = links.sign(claims);
      expect(url).toMatch(/^https:\/\/drive\.example\.com\/v1\/content\/[\w.-]+$/);
      expect(links.verify(linkOf(url))).toEqual(claims);
    }
  }
});

test('an expired, changed or foreign link is not valid', () => {
  const claims = { fileId, userId: 'ada', kind: 'inline', expiresAt } as const;
  const link = linkOf(links.sign(claims));
  for (let at = 0; at < link.length - 1; at += 1) expect(links.verify(flip(link, at))).toBeNull();
  const past = new Date(Date.now() - 1_000);
  expect(links.verify(linkOf(links.sign({ ...claims, expiresAt: past })))).toBeNull();
  const foreign = createLinks('https://drive.example.com', 'other');
  expect(links.verify(linkOf(foreign.sign(claims)))).toBeNull();
  for (const text of ['', '.', 'a.b', link.split('.')[0] ?? '', `${link}x`]) {
    expect(links.verify(text)).toBeNull();
  }
});
