import { once } from 'node:events';
import { type AddressInfo, connect } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { HttpError } from '../src/errors.js';
import { acceptRawBody } from '../src/raw-body.js';
import { type TestApp, testApp } from './helpers.js';

let kit: TestApp;
let url: string;
const logs: string[] = [];
beforeAll(async () => {
  kit = await testApp({
    config: { logLevel: 'info' },
    logStream: { write: (line) => logs.push(line) },
    routes: async (app) => {
      await app.register(async (raw) => {
        acceptRawBody(raw);
        raw.put('/v1/raw', { config: { access: 'public' } }, async (request) => {
          const body = await buffer(request.raw);
          return { parsed: request.body ?? null, bytes: body.length };
        });
      });
      app.put(
        '/v1/json',
        { config: { access: 'public' }, schema: { body: z.strictObject({ a: z.int() }) } },
        async (request) => request.body,
      );
      app.get('/v1/limit', { config: { access: 'public' } }, async () => {
        throw new HttpError('file_too_large', {
          errors: [{ field: 'size', message: 'At most 10 bytes' }],
        });
      });
    },
  });
  await kit.app.listen({ host: '127.0.0.1', port: 0 });
  url = `http://127.0.0.1:${(kit.app.server.address() as AddressInfo).port}`;
});
afterAll(() => kit.close());

test('a raw route gets the unread body, whatever its type and size', async () => {
  // Larger than the limit for JSON, which is 1 MB.
  const body = Buffer.alloc(2_000_000, '{');
  for (const type of ['application/json', 'text/html; charset=utf-8', 'x/y', undefined]) {
    const response = await fetch(`${url}/v1/raw`, {
      method: 'PUT',
      body,
      ...(type && { headers: { 'content-type': type } }),
    });
    expect(await response.json()).toEqual({ parsed: null, bytes: body.length });
  }
  const empty = await fetch(`${url}/v1/raw`, { method: 'PUT' });
  expect(await empty.json()).toEqual({ parsed: null, bytes: 0 });
});

test('the other routes still accept only JSON', async () => {
  const send = (type: string) =>
    fetch(`${url}/v1/json`, { method: 'PUT', body: '{"a":1}', headers: { 'content-type': type } });
  expect((await send('application/json')).status).toBe(200);
  expect((await send('application/octet-stream')).status).toBe(415);
});

test('the OpenAPI document describes a raw body', () => {
  const { paths } = kit.app.swagger() as unknown as {
    paths: Record<string, { put: { requestBody: unknown } }>;
  };
  expect(paths['/v1/raw']?.put.requestBody).toMatchObject({
    content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
  });
  expect(paths['/v1/json']?.put.requestBody).toMatchObject({ content: { 'application/json': {} } });
});

test('an interrupted upload is not logged as an unavailable dependency', async () => {
  logs.length = 0;
  const socket = connect(Number(new URL(url).port), '127.0.0.1');
  await once(socket, 'connect');
  socket.write('PUT /v1/raw HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\npartial');
  await new Promise((resolve) => setTimeout(resolve, 100));
  socket.destroy();
  await vi.waitFor(() => expect(logs.join('')).toContain('upload_interrupted'));
  const entry = logs
    .map((line) => JSON.parse(line))
    .find((log) => log.msg === 'upload_interrupted');
  expect(entry).toMatchObject({ level: 30, requestId: expect.any(String) });
  expect(logs.join('')).not.toMatch(/service_unavailable|"level":50/);
});

test('an error can name the field at fault', async () => {
  expect(await kit.call({}, 'GET', '/v1/limit')).toMatchObject({
    status: 422,
    body: { code: 'file_too_large', errors: [{ field: 'size', message: 'At most 10 bytes' }] },
  });
});
