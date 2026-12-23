import { createHash } from 'node:crypto';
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
