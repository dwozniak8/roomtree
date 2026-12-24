import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import {
  type CoreEvent,
  consumeEvents,
  createDatabase,
  migrate,
  registerConsumer,
} from '@roomtree/core';
import { createApp, loadConfig } from '@roomtree/service-kit';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { handleCoreEvent } from '../src/cleanup.js';
import { migrationsFolder } from '../src/migrations.js';
import { taskRoutes } from '../src/routes.js';

const KEY = 'test-server-key';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
// biome-ignore lint/suspicious/noExplicitAny: the body of any response.
type Response = { status: number; body: any };

/** The tasks service on its own databases, with shortcuts for calling it. */
export async function testTasks() {
  const [coreUrl, ownUrl] = await Promise.all([emptyDatabase(), emptyDatabase()]);
  const issuer = await createIssuer();
  const core = createDatabase(coreUrl);
  const db = createDatabase(ownUrl);
  await Promise.all([migrate(core), migrate(db, migrationsFolder)]);
  await registerConsumer(core, 'tasks');
  const config = loadConfig(
    {
      CORE_DATABASE_URL: coreUrl,
      DATABASE_URL: ownUrl,
      PUBLIC_URL: 'https://tasks.example.com',
      JWT_ISSUER: ISSUER,
      JWT_PUBLIC_KEY: issuer.publicKeyPem,
      SERVER_KEY_HASHES: createHash('sha256').update(KEY).digest('hex'),
      LOG_LEVEL: 'info',
    },
    { ownDatabase: true },
  );
  const logs: string[] = [];
  const app = await createApp({
    name: 'tasks',
    version: '0.0.0',
    config,
    db: core,
    ownDb: db,
    routes: taskRoutes(core, db),
    logStream: { write: (line) => logs.push(line) },
  });

  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;

  async function call(
    headers: Record<string, string>,
    method: Method,
    url: string,
    body?: Record<string, unknown>,
  ): Promise<Response> {
    const response = await app.inject({ method, url, headers, ...(body && { payload: body }) });
    return {
      status: response.statusCode,
      body: response.body ? response.json() : undefined,
    };
  }

  const server = (method: Method, url: string, body?: Record<string, unknown>) =>
    call({ 'x-roomtree-key': KEY }, method, url, body);

  const tokenOf = (sub: string, externalId: string) =>
    issuer.sign({ sub, name: sub, roomId: externalId });

  /** A person whose tokens are limited to the space `externalId`. */
  const person =
    (sub: string, externalId: string) =>
    async (method: Method, url: string, body?: Record<string, unknown>) => {
      const token = await tokenOf(sub, externalId);
      return call({ authorization: `Bearer ${token}` }, method, url, body);
    };

  let spaces = 0;
  /** A new space whose people have the given roles, and a public room in it. */
  async function space(roles: Record<string, string>) {
    spaces += 1;
    const externalId = `space-${spaces}`;
    const { id } = (await server('POST', '/v1/spaces', { name: externalId, externalId })).body;
    for (const [userId, role] of Object.entries(roles)) {
      await server('PUT', `/v1/users/${userId}`, { name: userId });
      await server('PUT', `/v1/rooms/${id}/members/${userId}`, { role });
    }
    const room = (await server('POST', `/v1/rooms/${id}/children`, { name: 'General' })).body;
    return {
      id: id as string,
      room: room.id as string,
      as: (sub: string) => person(sub, externalId),
      token: (sub: string) => tokenOf(sub, externalId),
    };
  }

  return {
    /** The OpenAPI document as YAML. */
    document: () => app.swagger({ yaml: true }),
    baseUrl: `http://127.0.0.1:${port}`,
    core,
    db,
    logs,
    server,
    space,
    /** Handles the waiting events of core, as the running service does every second. */
    handleEvents: async () => {
      while (await consumeEvents(core, 'tasks', (event: CoreEvent) => handleCoreEvent(event, db)));
    },
    close: async () => {
      await app.close();
      await Promise.all([core.$client.end(), db.$client.end()]);
    },
  };
}

export type TestTasks = Awaited<ReturnType<typeof testTasks>>;
