import { once } from 'node:events';
import { connect as connectSocket } from 'node:net';
import { Readable } from 'node:stream';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { Storage } from '../src/storage.js';
import { KEY, sha256, type TestDrive, testDrive } from './helpers.js';

const opened: Readable[] = [];
let broken = false;
let stalled = false;
let stoppedWaiting = false;
let drive: TestDrive;
beforeAll(async () => {
  drive = await testDrive({
    wrap: (storage): Storage => ({
      ...storage,
      get: async (...args) => {
        if (stalled) {
          const [, , signal] = args;
          await once(signal, 'abort');
          stoppedWaiting = true;
          throw signal.reason;
        }
        const body = await storage.get(...args);
        if (body) opened.push(body);
        if (!broken || !body) return body;
        body.on('error', () => {}).destroy();
        return Readable.from(
          (async function* () {
            yield Buffer.from('par');
            await new Promise((resolve) => setTimeout(resolve, 50));
            throw new Error('the storage is gone');
          })(),
        );
      },
    }),
  });
});
afterAll(() => drive.close());

async function shared(content: string | Buffer = '0123456789', input: object = {}) {
  const space = await drive.space({ ada: 'member', ben: 'member' });
  const file = await drive.upload(space.as('ada'), space.room, content, {
    contentType: 'text/plain',
    ...input,
  });
  const { links } = (await space.as('ben')('GET', `/v1/files/${file.id}`)).body;
  const load = (headers?: Record<string, string>, init?: RequestInit) =>
    fetch(drive.local(links.download), { ...init, ...(headers && { headers }) });
  return { ...space, file, links, load };
}

const codeOf = async (response: Response) => [
  response.status,
  ((await response.json()) as { code: string }).code,
];

test('a link gives the content without a token, with safe headers', async () => {
  const { file, links, load } = await shared('hello', { name: 'zażółć "1".txt' });
  const lifetime = Date.parse(links.expiresAt) - Date.now();
  expect(lifetime).toBeGreaterThan(3_590_000);
  expect(lifetime).toBeLessThanOrEqual(3_600_000);
  const response = await load();
  expect(response.status).toBe(200);
  const common = {
    'content-length': '5',
    'accept-ranges': 'bytes',
    etag: `"${sha256('hello')}"`,
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'referrer-policy': 'no-referrer',
  };
  const name = `filename="za____ _1_.txt"; filename*=UTF-8''za%C5%BC%C3%B3%C5%82%C4%87%20%221%22.txt`;
  expect(Object.fromEntries(response.headers)).toMatchObject({
    ...common,
    'content-type': 'text/plain; charset=utf-8',
    'content-disposition': `attachment; ${name}`,
  });
  expect(await response.text()).toBe('hello');
  const inline = await fetch(drive.local(links.inline));
  expect(Object.fromEntries(inline.headers)).toMatchObject({
    ...common,
    'content-disposition': `inline; ${name}`,
  });
  expect(await inline.text()).toBe('hello');
  expect(file.links.download).not.toBe(links.download);
});

test('a type that could run something is only ever downloaded', async () => {
  for (const contentType of ['text/html', 'image/svg+xml', 'application/pdf', 'x/y']) {
    const { links, load } = await shared('<script>1</script>', { contentType });
    expect(links.inline).toBeNull();
    const { headers } = await load();
    expect(headers.get('content-type')).toBe('application/octet-stream');
    expect(headers.get('content-disposition')).toMatch(/^attachment; /);
  }
});

test('one range is supported', async () => {
  const { load } = await shared();
  const part = await load({ range: 'bytes=2-4' });
  expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([
    206,
    'bytes 2-4/10',
    '234',
  ]);
  expect(await (await load({ range: 'bytes=-2' })).text()).toBe('89');
  const beyond = await load({ range: 'bytes=10-' });
  expect(beyond.headers.get('content-range')).toBe('bytes */10');
  expect(await codeOf(beyond)).toEqual([416, 'invalid_range']);
  // The part belongs to another version, so the client needs everything.
  const stale = await load({ range: 'bytes=2-4', 'if-range': '"other"' });
  expect([stale.status, await stale.text()]).toEqual([200, '0123456789']);
});

test('a browser that has the content already is told so, but only while access remains', async () => {
  const { id, links, load } = await shared();
  const etag = `"${sha256('0123456789')}"`;
  opened.length = 0;
  const response = await load({ 'if-none-match': etag });
  expect([response.status, await response.text()]).toEqual([304, '']);
  expect(opened).toEqual([]);
  await drive.server('DELETE', `/v1/rooms/${id}/members/ben`);
  expect((await load({ 'if-none-match': etag })).status).toBe(404);
  expect(links.download).toBeTruthy();
});

test('HEAD describes the content without loading it', async () => {
  const { load } = await shared();
  opened.length = 0;
  const response = await load(undefined, { method: 'HEAD' });
  expect([response.status, response.headers.get('content-length')]).toEqual([200, '10']);
  expect(opened).toEqual([]);
});

test('every way of losing access ends a link at once', async () => {
  const ways: Record<string, (at: Awaited<ReturnType<typeof shared>>) => Promise<unknown>> = {
    'a removed role': ({ id }) => drive.server('DELETE', `/v1/rooms/${id}/members/ben`),
    'a private room': async ({ room }) =>
      drive.server('PATCH', `/v1/rooms/${room}`, { isPrivate: true }),
    'a disabled user': () => drive.server('PUT', '/v1/users/ben', { name: 'ben', disabled: true }),
    'a deleted user': () => drive.server('DELETE', '/v1/users/ben'),
    'a deleted room': ({ room }) => drive.server('DELETE', `/v1/rooms/${room}`),
    'a deleted file': ({ file }) => drive.server('DELETE', `/v1/files/${file.id}`),
  };
  for (const [way, lose] of Object.entries(ways)) {
    const at = await shared();
    expect((await at.load()).status, way).toBe(200);
    await lose(at);
    expect(await codeOf(await at.load()), way).toEqual([404, 'file_not_found']);
    await drive.server('PUT', '/v1/users/ben', { name: 'ben', disabled: false });
  }
});

test('a link of the server key works until the file or its room is deleted', async () => {
  const { room, file } = await shared();
  const { links } = (await drive.server('GET', `/v1/files/${file.id}`)).body;
  const load = () => fetch(drive.local(links.download));
  expect((await load()).status).toBe(200);
  await drive.server('DELETE', `/v1/rooms/${room}`);
  expect(await codeOf(await load())).toEqual([404, 'file_not_found']);
});

test('a changed link is refused, and no link appears in the logs', async () => {
  const { links } = await shared('x', { name: 'secret-name.txt', metadata: { a: 'secret-data' } });
  const last = links.download.at(-10) === 'A' ? 'B' : 'A';
  const changed = links.download.slice(0, -10) + last + links.download.slice(-9);
  const response = await fetch(drive.local(changed));
  expect(await codeOf(response)).toEqual([403, 'invalid_link']);
  await (await fetch(drive.local(links.download))).text();
  const logs = drive.logs.join('');
  expect(logs).toContain('/v1/content/:link');
  expect(logs).not.toMatch(/content\/[\w-]{20}|secret-name|secret-data/);
  expect(logs).not.toContain(links.download.split('/').at(-1));
});

test('an error has the safe headers too', async () => {
  const { file, links, load } = await shared();
  const responses = [
    await fetch(`${drive.origin}/v1/content/changed`),
    await load({ range: 'bytes=10-' }),
  ];
  await drive.server('DELETE', `/v1/files/${file.id}`);
  responses.push(await fetch(drive.local(links.download)));
  expect(responses.map(({ status }) => status)).toEqual([403, 416, 404]);
  for (const { headers } of responses) {
    expect(Object.fromEntries(headers)).toMatchObject({
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
      'referrer-policy': 'no-referrer',
    });
  }
});

test('content that the storage has lost is reported and logged', async () => {
  const { file, load } = await shared();
  const { rows } = await drive.db.execute<{ id: string }>(
    sql`select object_id as id from files where id = ${file.id}`,
  );
  await drive.storage.delete(String(rows[0]?.id));
  drive.logs.length = 0;
  expect(await codeOf(await load())).toEqual([404, 'content_missing']);
  const error = drive.logs.map((line) => JSON.parse(line)).find(({ level }) => level === 50);
  expect(error).toMatchObject({ msg: 'content_missing', fileId: file.id });
  // An error that a browser keeps under the tag of the content would hide the restored content.
  expect((await load()).headers.get('etag')).toBeNull();
});

test('an error after the first byte ends the connection', async () => {
  const { load } = await shared();
  broken = true;
  try {
    const response = await load();
    expect(response.headers.get('content-length')).toBe('10');
    await expect(response.text()).rejects.toThrow();
  } finally {
    broken = false;
  }
  expect((await load()).status).toBe(200);
});

test('a client that disconnects during a download leaves no open stream', async () => {
  const { links } = await shared(Buffer.alloc(20_000_000));
  opened.length = 0;
  const socket = connectSocket(drive.port, '127.0.0.1');
  const { pathname } = new URL(links.download);
  socket.write(`GET ${pathname} HTTP/1.1\r\nHost: x\r\n\r\n`);
  await once(socket, 'data');
  socket.pause();
  socket.destroy();
  await vi.waitFor(() => expect(opened.map((body) => body.destroyed)).toEqual([true]));
});

test('a client that disconnects before the storage answers is not an error', async () => {
  const { links } = await shared();
  drive.logs.length = 0;
  stalled = true;
  try {
    // Not `fetch`: after an abort it opens a spare connection, for which the server then waits.
    const socket = connectSocket(drive.port, '127.0.0.1');
    socket.write(`GET ${new URL(links.download).pathname} HTTP/1.1\r\nHost: x\r\n\r\n`);
    await vi.waitFor(() => expect(drive.logs.join('')).toContain('/v1/content/:link'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stoppedWaiting).toBe(false);
    socket.destroy();
    await vi.waitFor(() => expect(stoppedWaiting).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    stalled = false;
  }
  expect(drive.logs.join('')).not.toMatch(/"level":[56]0/);
});

test('a token gives the content too, for a program that calls drive for a person', async () => {
  const { file, as, id } = await shared('hello', { name: 'zażółć.html', contentType: 'text/html' });
  const url = `${drive.origin}/v1/files/${file.id}/content`;
  const load = async (sub: string, init?: RequestInit) =>
    fetch(url, { ...init, headers: { ...(await as(sub).headers()), ...init?.headers } });
  const response = await load('ben');
  expect(response.status).toBe(200);
  expect(Object.fromEntries(response.headers)).toMatchObject({
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="za____.html"; filename*=UTF-8''za%C5%BC%C3%B3%C5%82%C4%87.html`,
    'content-length': '5',
    etag: `"${sha256('hello')}"`,
    'cache-control': 'private, no-cache',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
  });
  expect(await response.text()).toBe('hello');
  const part = await load('ben', { headers: { range: 'bytes=1-2' } });
  expect([part.status, await part.text()]).toEqual([206, 'el']);
  const server = await fetch(url, { headers: { 'x-roomtree-key': KEY } });
  expect(await server.text()).toBe('hello');

  expect(await codeOf(await fetch(url))).toEqual([401, 'credentials_required']);
  expect(await codeOf(await load('carl'))).toEqual([404, 'file_not_found']);
  await drive.server('DELETE', `/v1/rooms/${id}/members/ben`);
  const refused = await load('ben');
  expect(refused.headers.get('x-content-type-options')).toBe('nosniff');
  expect(await codeOf(refused)).toEqual([404, 'file_not_found']);
});

test('an image is not displayed for a token: its type is in the data of the file', async () => {
  const { file, as } = await shared('PNG', { contentType: 'image/png' });
  const response = await fetch(`${drive.origin}/v1/files/${file.id}/content`, {
    headers: await as('ben').headers(),
  });
  expect(response.headers.get('content-type')).toBe('application/octet-stream');
  expect(response.headers.get('content-disposition')).toMatch(/^attachment; /);
});

test('a file that waits for its content has none, also for its uploader', async () => {
  const space = await drive.space({ ada: 'member', ben: 'member' });
  const ada = space.as('ada');
  const { body } = await ada('POST', `/v1/rooms/${space.room}/files`, { name: 'a.txt', size: 1 });
  expect(await ada('GET', `/v1/files/${body.id}`)).toMatchObject({ status: 200 });
  for (const person of [ada, space.as('ben')]) {
    const response = await fetch(`${drive.origin}/v1/files/${body.id}/content`, {
      headers: await person.headers(),
    });
    expect(await codeOf(response)).toEqual([404, 'file_not_found']);
  }
});
