import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createDatabase, type Database, heartbeat, migrate } from '@roomtree/core';
import { createApp, loadConfig } from '@roomtree/service-kit';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { directoryRoutes } from '../src/routes.js';

const manifest = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
const { version } = JSON.parse(manifest) as { version: string };
const KEY = 'test-server-key';
const issuer = await createIssuer();
let db: Database;
let app: Awaited<ReturnType<typeof createApp>>;
beforeAll(async () => {
  const url = await emptyDatabase();
  db = createDatabase(url);
  await migrate(db);
  const config = loadConfig({
    CORE_DATABASE_URL: url,
    PUBLIC_URL: 'https://dashboard.example.com',
    JWT_ISSUER: ISSUER,
    JWT_PUBLIC_KEY: issuer.publicKeyPem,
    SERVER_KEY_HASHES: createHash('sha256').update(KEY).digest('hex'),
    LOG_LEVEL: 'error',
  });
  const routes = directoryRoutes(db);
  app = await createApp({ name: 'dashboard', version, config, db, routes });
});
afterAll(async () => {
  await app.close();
  await db.$client.end();
});

test('users see the directory, and only the server removes services', async () => {
  const chat = { name: 'chat', publicUrl: 'https://chat.example.com', version: '1.0.0' };
  await heartbeat(db, chat);
  const user = { authorization: `Bearer ${await issuer.sign({ role: 'viewer' })}` };
  const server = { 'x-roomtree-key': KEY };

  const list = await app.inject({ url: '/v1/services', headers: user });
  expect(list.statusCode).toBe(200);
  expect(list.json()).toEqual({ items: [{ ...chat, state: 'available' }], nextCursor: null });

  const remove = { method: 'DELETE', url: '/v1/services/chat' } as const;
  expect((await app.inject({ ...remove, headers: user })).statusCode).toBe(401);
  expect((await app.inject({ ...remove, headers: server })).statusCode).toBe(204);
  const again = await app.inject({ ...remove, headers: server });
  expect(again.json()).toMatchObject({ status: 404, code: 'service_not_found' });
});

test('the server key lists services, and a request without credentials is refused', async () => {
  const drive = { name: 'drive', publicUrl: 'https://drive.example.com', version: '1.0.0' };
  await heartbeat(db, drive);

  const list = await app.inject({ url: '/v1/services', headers: { 'x-roomtree-key': KEY } });
  expect(list.statusCode).toBe(200);
  expect(list.json().items).toContainEqual({ ...drive, state: 'available' });

  const anonymous = await app.inject({ url: '/v1/services' });
  expect(anonymous.statusCode).toBe(401);
  expect(anonymous.json()).toMatchObject({ code: 'credentials_required' });
});

test('the committed OpenAPI document is up to date', async () => {
  // After a deliberate change of the API, run `pnpm generate`.
  const document = app.swagger({ yaml: true });
  await expect(document).toMatchFileSnapshot('../../../docs/api/dashboard.yaml');
});
