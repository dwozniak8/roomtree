import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, expect, test } from 'vitest';
import { createMail, type MailMessage } from '../src/mail.js';

const servers: ReturnType<typeof createServer>[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function fakeMail(answer: RequestListener) {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.setHeader('content-type', 'application/octet-stream');
    answer(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { requests, mail: createMail({ baseUrl, token: () => 'token' }) };
}

const attachment = (id: string, contentId: string | null, type = 'image/png', size = 3) => ({
  id,
  contentId,
  type,
  size,
  name: 'x',
});
const message = (html: string | null, attachments: MailMessage['attachments']) =>
  ({ id: 'm1', mailboxId: 'b1', html, attachments }) as MailMessage;

test('images of a message become data URLs', async () => {
  const { mail, requests } = await fakeMail((_request, response) => response.end('PNG'));
  const html =
    '<p>src="cid:a"</p><img alt="x" src="cid:a" /><img src="cid:b%20&amp;c" />' +
    '<img src="cid:a" /><img src="cid:missing" /><img src="https://example.com/x.png" />';
  const loaded = await mail.loadImages(
    message(html, [attachment('2', 'a'), attachment('3', 'b &c', 'image/jpeg')]),
  );
  expect(loaded).toBe(
    '<p>src="cid:a"</p><img alt="x" src="data:image/png;base64,UE5H" />' +
      '<img src="data:image/jpeg;base64,UE5H" /><img src="data:image/png;base64,UE5H" />' +
      '<img src="cid:missing" /><img src="https://example.com/x.png" />',
  );
  // Each image is loaded once.
  expect(requests.toSorted()).toEqual([
    '/v1/mailboxes/b1/messages/m1/attachments/2',
    '/v1/mailboxes/b1/messages/m1/attachments/3',
  ]);
});

test('only small pictures are loaded, and only those that the text displays', async () => {
  const { mail, requests } = await fakeMail((_request, response) => response.end('x'));
  const html = '<img src="cid:svg" /><img src="cid:big" /><img src="cid:odd" />';
  const attachments = [
    attachment('1', 'svg', 'image/svg+xml'),
    attachment('2', 'big', 'image/png', 50_000_000),
    attachment('3', 'odd', 'image/png"><script>'),
    attachment('4', 'unused'),
  ];
  expect(await mail.loadImages(message(html, attachments))).toBe(html);
  expect(await mail.loadImages(message(null, attachments))).toBeNull();
  expect(requests).toEqual([]);
});

test('content is only accepted from mail, and only when it was asked for', async () => {
  let type = 'application/octet-stream';
  const { mail } = await fakeMail((_request, response) =>
    response.writeHead(200, { 'content-type': type }).end('x'),
  );
  const path = { id: 'b1', messageId: 'm1', partId: '2' };
  const load = (parseAs: 'json' | 'blob') =>
    mail.GET('/v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}', {
      params: { path },
      parseAs,
    });
  expect(((await load('blob')).data as unknown as Blob).size).toBe(1);
  expect((await load('json')).error?.code).toBe('unexpected_response');
  type = 'text/html';
  expect((await load('blob')).error?.code).toBe('unexpected_response');
});

test('an image that cannot be loaded does not hide the message', async () => {
  const { mail } = await fakeMail((request, response) => {
    if (request.url?.endsWith('/1')) request.socket.destroy();
    else response.writeHead(404, { 'content-type': 'application/problem+json' }).end('{}');
  });
  const html = '<img src="cid:a" /><img src="cid:b" />';
  const attachments = [attachment('1', 'a'), attachment('2', 'b')];
  expect(await mail.loadImages(message(html, attachments))).toBe(html);
});
