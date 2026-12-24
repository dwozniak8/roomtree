import type { MessageStructureObject } from 'imapflow';
import { expect, test } from 'vitest';
import { assemble, describe } from '../src/structure.js';

const text = (
  part: string,
  more: Partial<MessageStructureObject> = {},
): MessageStructureObject => ({
  part,
  type: 'text/plain',
  size: 5,
  ...more,
});

test('names of attachments lead nowhere and hide nothing', () => {
  const nameOf = (filename: string) =>
    describe(text('1', { disposition: 'attachment', dispositionParameters: { filename } }))
      .attachments[0]?.name;
  expect(nameOf('../../etc/passwd')).toBe('.._.._etc_passwd');
  expect(nameOf('C:\\x.exe')).toBe('C:_x.exe');
  expect(nameOf('photo\u202Egnp.exe')).toBe('photognp.exe');
  expect(nameOf('a\r\nSet-Cookie: x')).toBe('aSet-Cookie: x');
  expect(nameOf('a\0.pdf')).toBe('a.pdf');
  expect(nameOf('..')).toBe('attachment');
  expect(nameOf('   ')).toBe('attachment');
  expect(nameOf('\ud800.txt')).toBe('\ufffd.txt');
  expect(nameOf('x'.repeat(10_000))).toHaveLength(255);
});

test('nothing from the structure can add a header or a part to the message for the parser', () => {
  const structure = describe({
    type: 'multipart/mixed; x\r\nX-Evil: 1',
    childNodes: [
      text('1', {
        parameters: { charset: 'utf-8"\r\nX-Evil: 1', format: 'flowed' },
        encoding: '7bit\r\nX-Evil: 1',
      }),
    ],
  } as MessageStructureObject);
  const message = assemble(structure, new Map([['1', Buffer.from('hello')]])).toString();
  expect(message).toContain('hello');
  expect(message).toContain('format="flowed"');
  expect(message).not.toContain('X-Evil');
  const odd = describe({ part: '1', type: 'image/png\r\nx: y' });
  expect(odd.attachments[0]?.type).toBe('application/octet-stream');
});

test('only the first texts of a crafted message are displayed', () => {
  const childNodes = Array.from({ length: 80 }, (_, index) => text(String(index + 1)));
  const { texts, attachments } = describe({ type: 'multipart/mixed', childNodes });
  expect([texts.length, attachments.length]).toEqual([50, 30]);
});

test('the number of an image has a limit, like every name', () => {
  const idOf = (id: string) => describe({ part: '1', type: 'image/png', id }).attachments[0];
  expect(idOf(`<${'x'.repeat(255)}>`)?.contentId).toHaveLength(255);
  expect(idOf(`<${'x'.repeat(256)}>`)?.contentId).toBeNull();
});
