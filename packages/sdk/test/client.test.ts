import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDatabase, type Database, migrate } from '@roomtree/core';
import { createApp, loadConfig } from '@roomtree/service-kit';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { createRoomtree } from '../src/index.js';

const SERVER_KEY = 'test-server-key';
const issuer = await createIssuer();
let db: Database;
let app: Awaited<ReturnType<typeof createApp>>;
let baseUrl: string;
beforeAll(async () => {
  const url = await emptyDatabase();
  db = createDatabase(url);
  await migrate(db);
  const config = loadConfig({
    CORE_DATABASE_URL: url,
    PUBLIC_URL: 'http://localhost',
    JWT_ISSUER: ISSUER,
    JWT_PUBLIC_KEY: issuer.publicKeyPem,
    SERVER_KEY_HASHES: createHash('sha256').update(SERVER_KEY).digest('hex'),
    LOG_LEVEL: 'error',
  });
  app = await createApp({ name: 'test', version: '1.0.0', config, db });
  baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
});
afterAll(async () => {
  await app.close();
  await db.$client.end();
});

test('a user lists rooms and creates a child room', async () => {
  const token = vi.fn(() => issuer.sign({ role: 'member', roomName: 'Acme' }));
  const roomtree = createRoomtree({ baseUrl, token });
  const { data: rooms } = await roomtree.GET('/v1/rooms');
  const space = rooms?.items[0];
  expect(space).toMatchObject({ name: 'Acme', type: 'space' });
  const { data: room } = await roomtree.POST('/v1/rooms/{id}/children', {
    params: { path: { id: space?.id ?? '' } },
    body: { name: 'General' },
  });
  expect(room).toMatchObject({ name: 'General', parentId: space?.id, role: 'admin' });
  // A fresh token for every request, so that an expired one can be replaced.
  expect(token).toHaveBeenCalledTimes(2);
});

test('an error has a stable code', async () => {
  const roomtree = createRoomtree({ baseUrl, token: () => issuer.sign({ role: 'member' }) });
  const { data, error, response } = await roomtree.GET('/v1/rooms/{id}', {
    params: { path: { id: 'missing' } },
  });
  expect(data).toBeUndefined();
  expect(error?.code).toBe('room_not_found');
  expect(response.status).toBe(404);
});

test('a backend uses the server key, and user IDs are encoded', async () => {
  const roomtree = createRoomtree({ baseUrl, serverKey: SERVER_KEY });
  const path = { userId: 'auth0|1/2' };
  await roomtree.PUT('/v1/users/{userId}', { params: { path }, body: { name: 'Bob' } });
  const { data } = await roomtree.GET('/v1/users/{userId}', { params: { path } });
  expect(data).toMatchObject({ id: 'auth0|1/2', name: 'Bob' });
  const removed = await roomtree.DELETE('/v1/users/{userId}', { params: { path } });
  expect(removed.error).toBeUndefined();
  expect(removed.response.status).toBe(204);
});

interface Stub {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

/** A plain HTTP server that records the paths it receives. */
async function stub(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Stub> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? '');
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('a redirect is an unexpected response, and the server key is not sent to its target', async () => {
  const target = await stub((_req, res) => res.end('{}'));
  const origin = await stub((_req, res) => {
    res.writeHead(302, { location: `${target.url}/v1/rooms` }).end();
  });
  try {
    const roomtree = createRoomtree({ baseUrl: origin.url, serverKey: SERVER_KEY });
    const { data, error, response } = await roomtree.GET('/v1/rooms');
    expect(data).toBeUndefined();
    expect(error?.code).toBe('unexpected_response');
    expect(response.status).toBe(502);
    expect(target.requests).toEqual([]);
  } finally {
    await origin.close();
    await target.close();
  }
});

test('a response that fails before it arrives is reported with status 502', async () => {
  const roomtree = createRoomtree({
    baseUrl,
    fetch: async () => Response.error(),
  });
  const { data, error, response } = await roomtree.GET('/v1/rooms');
  expect(data).toBeUndefined();
  expect(error?.code).toBe('unexpected_response');
  expect(response.status).toBe(502);
});

test('a 304 response is reported with status 502', async () => {
  const server = await stub((_req, res) => {
    res.writeHead(304).end();
  });
  try {
    const roomtree = createRoomtree({ baseUrl: server.url });
    const { error, response } = await roomtree.GET('/v1/rooms');
    expect(error?.code).toBe('unexpected_response');
    expect(response.status).toBe(502);
  } finally {
    await server.close();
  }
});

test('the retry-after header of an unexpected response is kept', async () => {
  const server = await stub((_req, res) => {
    res.writeHead(503, { 'content-type': 'text/html', 'retry-after': '120' }).end('<h1>Busy</h1>');
  });
  try {
    const roomtree = createRoomtree({ baseUrl: server.url });
    const { error, response } = await roomtree.GET('/v1/rooms');
    expect(error?.code).toBe('unexpected_response');
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('120');
  } finally {
    await server.close();
  }
});

test('a token that rejects makes the call reject, and nothing is sent', async () => {
  const server = await stub((_req, res) => res.end('{}'));
  try {
    const roomtree = createRoomtree({
      baseUrl: server.url,
      token: async () => {
        throw new Error('no token');
      },
    });
    await expect(roomtree.GET('/v1/rooms')).rejects.toThrow('no token');
    expect(server.requests).toEqual([]);
  } finally {
    await server.close();
  }
});

const unexpected = [
  {
    name: '502 with HTML',
    status: 502,
    headers: { 'content-type': 'text/html' },
    body: '<h1>Bad Gateway</h1>',
  },
  { name: '502 with Content-Length 0', status: 502, headers: { 'content-length': '0' }, body: '' },
  {
    name: '503 with an empty chunked body',
    status: 503,
    headers: { 'transfer-encoding': 'chunked' },
    body: '',
  },
  {
    name: '200 with HTML',
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: '<html></html>',
  },
];
for (const { name, status, headers, body } of unexpected) {
  test(`a response that did not come from Roomtree (${name}) is reported as a problem`, async () => {
    const server = await stub((_req, res) => {
      res.writeHead(status, headers).end(body);
    });
    try {
      const roomtree = createRoomtree({ baseUrl: server.url });
      const { data, error, response } = await roomtree.GET('/v1/rooms');
      expect(data).toBeUndefined();
      expect(error?.code).toBe('unexpected_response');
      expect(response.status).toBe(status === 200 ? 502 : status);
    } finally {
      await server.close();
    }
  });
}

test('a token and a server key cannot be given together', () => {
  // @ts-expect-error A client uses either a user token or the server key, not both.
  createRoomtree({ baseUrl, token: () => 'token', serverKey: SERVER_KEY });
});
