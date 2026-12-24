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

const images = (count: number) =>
  Array.from({ length: count }, (_, index) => `<img src="cid:${index}" />`).join('');
const loadedIn = (html: string | null) => html?.split('src="data:').length ?? 0;

test('at most 50 images are loaded, a few at a time', async () => {
  let running = 0;
  let most = 0;
  const { mail, requests } = await fakeMail((_request, response) => {
    running += 1;
    most = Math.max(most, running);
    setTimeout(() => {
      running -= 1;
      response.end('PNG');
    }, 10);
  });
  const attachments = Array.from({ length: 60 }, (_, index) => attachment(`${index}`, `${index}`));
  const loaded = await mail.loadImages(message(images(60), attachments));
  expect(requests).toHaveLength(50);
  expect(loadedIn(loaded) - 1).toBe(50);
  expect(loaded).toContain('<img src="cid:50" />');
  expect(most).toBe(4);
});

test('images of a message have at most 25 MB in total, counted wherever they appear', async () => {
  const { mail, requests } = await fakeMail((_request, response) => response.end('PNG'));
  const large = (id: string, size = 5_000_000) => attachment(id, id, 'image/png', size);
  const seven = Array.from({ length: 7 }, (_, index) => large(`${index}`, 4_000_000));
  // A smaller one after those still fits.
  const loaded = await mail.loadImages(message(images(8), [...seven, large('7', 1_000_000)]));
  expect(requests.map((url) => url.split('/').at(-1)).toSorted()).toEqual([
    '0',
    '1',
    '2',
    '3',
    '4',
    '5',
    '7',
  ]);
  expect(loaded).toContain('<img src="cid:6" />');
  // In the page, one image shown a thousand times takes as much memory as a thousand images.
  requests.length = 0;
  const html = '<img src="cid:0" />'.repeat(1_000);
  expect(await mail.loadImages(message(html, [large('0')]))).toBe(html);
  expect(requests).toEqual([]);
  expect(loadedIn(await mail.loadImages(message(html, [large('0', 100)]))) - 1).toBe(1_000);
});
