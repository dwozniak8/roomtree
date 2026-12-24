import { expect, test } from 'vitest';
import { anyAttachments, attachments, idsQuery, normalizeAttachment } from '../src/index.js';

const accepts = (value: unknown) => attachments.safeParse(value).success;

test('attachments are references to anything, in the order given', () => {
  const list = [
    { type: 'drive.file', id: '019b0000-0000-7000-8000-000000000000' },
    { type: 'acme-2.invoice', id: 'any text / żółć' },
    // The same ID of another type is another thing.
    { type: 'acme.invoice', id: 'any text / żółć' },
  ];
  expect(attachments.parse(list)).toEqual(list);
  expect(accepts([])).toBe(true);
});

test.each([
  'file',
  'drive.',
  '.file',
  'drive.file.old',
  'Drive.file',
  'drive.my file',
  'dr_ive.file',
  'drive.file\n',
  `drive.${'x'.repeat(95)}`,
])('%j is not a type of an attachment', (type) => {
  expect(accepts([{ type, id: '1' }])).toBe(false);
});

test('an attachment has limits', () => {
  const type = `drive.${'x'.repeat(94)}`;
  expect(accepts([{ type, id: 'x'.repeat(255) }])).toBe(true);
  for (const id of ['', 'x'.repeat(256), 1, undefined]) expect(accepts([{ type, id }])).toBe(false);
  expect(accepts([{ type, id: '1', name: 'x' }])).toBe(false);
  const many = (count: number) => Array.from({ length: count }, (_, id) => ({ type, id: `${id}` }));
  expect(accepts(many(20))).toBe(true);
  expect(accepts(many(21))).toBe(false);
  expect(accepts([...many(2), { id: '1', type }])).toBe(false);
  const id = 'a3bb189e-8bf9-4c4b-9c5b-1f2e3d4c5b6a';
  expect(accepts([id, id.toUpperCase()].map((id) => ({ type, id })))).toBe(false);
  // In another application these can be two things.
  expect(accepts(['aB', 'ab'].map((id) => ({ type, id })))).toBe(true);
});

test('an ID that cannot be part of an address or be stored is refused', () => {
  const type = 'acme.invoice';
  for (const id of ['.', '..', '\ud800', 'a\udc00b', '\udc00\ud800']) {
    expect(accepts([{ type, id }]), JSON.stringify(id)).toBe(false);
  }
  for (const id of ['...', '.a', '../a', '👍', '\ud83d\udc4d']) {
    expect(accepts([{ type, id }]), id).toBe(true);
  }
});

test('a service can have its own limit, and one way to write a UUID', () => {
  const list = Array.from({ length: 101 }, (_, id) => ({ type: 'acme.invoice', id: `${id}` }));
  expect(anyAttachments.parse(list)).toEqual(list);
  expect(anyAttachments.safeParse([...list, list[0]]).success).toBe(false);
  const id = 'A3BB189E-8BF9-4C4B-9C5B-1F2E3D4C5B6A';
  expect(normalizeAttachment({ type: 'drive.file', id }).id).toBe(id.toLowerCase());
  expect(normalizeAttachment({ type: 'acme.invoice', id: 'aB' }).id).toBe('aB');
});

test('IDs are separated by commas, at most 100', () => {
  const parse = (count: number) =>
    idsQuery.safeParse({ ids: Array.from({ length: count }, (_, id) => id).join(',') });
  expect(parse(100).success).toBe(true);
  expect(parse(101).success).toBe(false);
  expect(parse(0).success).toBe(false);
});
