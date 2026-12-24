import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { compose, type Draft } from '../src/compose.js';

const draft = (changes: object = {}): Draft => ({
  from: { name: '', address: 'ada@example.test' },
  to: [{ name: '', address: 'bob@example.test' }],
  cc: [],
  bcc: [],
  subject: 'Hello',
  text: 'Hi',
  html: undefined,
  messageId: '<a@example.test>',
  inReplyTo: undefined,
  references: [],
  attachments: [],
  ...changes,
});
const attachment = (changes: object) => ({
  name: 'a.txt',
  type: 'text/plain',
  contentId: null,
  content: Readable.from([Buffer.from('content')]),
  ...changes,
});

test('no file and no address is ever read, even if a value asks for it', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests += 1;
    response.end('secret');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const href = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  // The routes accept only text, so this is the second barrier.
  for (const source of [{ path: fileURLToPath(import.meta.url) }, { href }, { path: href }]) {
    for (const changes of [
      { text: source },
      { html: source },
      { attachments: [attachment({ content: source })] },
    ]) {
      await expect(compose(draft(changes), 1_000_000), JSON.stringify(changes)).rejects.toThrow(
        /access rejected/i,
      );
    }
  }
  expect(requests).toBe(0);
  server.close();
});

test('a value cannot add a header', async () => {
  const evil = 'x\r\nBcc: eve@example.test\r\n\r\nBody';
  const { message, copy } = await compose(
    draft({
      from: { name: evil, address: 'ada@example.test' },
      to: [{ name: evil, address: 'bob@example.test' }],
      bcc: [{ name: evil, address: 'cleo@example.test' }],
      subject: evil,
      attachments: [attachment({ name: evil, contentId: null })],
    }),
    1_000_000,
  );
  expect(message.toString()).not.toMatch(/^bcc/im);
  expect(message.toString()).not.toContain('cleo@example.test');
  expect(copy.toString().match(/^bcc/gim)).toHaveLength(1);
  expect(copy.toString()).toMatch(/^Bcc: (.|\r\n )*<cleo@example\.test>\r\n[A-Z]/);
});

test('a hundred hidden recipients are all in the copy', async () => {
  const bcc = Array.from({ length: 100 }, (_, index) => ({
    name: `Pań ${index}`,
    address: `p${index}@example.test`,
  }));
  const { message, copy } = await compose(draft({ bcc }), 1_000_000);
  const hidden = copy.subarray(0, copy.length - message.length).toString();
  expect(hidden.match(/<p\d+@example\.test>/g)).toHaveLength(100);
  expect(hidden).toMatch(/^Bcc: .*(\r\n .+)*\r\n$/);
});

test('an attachment without end stops at the limit', async () => {
  let isClosed = false;
  function* endless() {
    try {
      for (;;) yield Buffer.alloc(100_000);
    } finally {
      isClosed = true;
    }
  }
  const attachments = [attachment({ content: Readable.from(endless()) })];
  await expect(compose(draft({ attachments }), 1_000_000)).rejects.toMatchObject({
    code: 'message_too_large',
  });
  await expect.poll(() => isClosed).toBe(true);
});
