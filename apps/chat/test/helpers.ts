import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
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
import { vi } from 'vitest';
import { handleCoreEvent } from '../src/cleanup.js';
import type { LiveOptions } from '../src/live/options.js';
import { migrationsFolder } from '../src/migrations.js';
import { chatRoutes } from '../src/routes.js';

const KEY = 'test-server-key';
export const ORIGIN = 'https://app.example.com';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
// biome-ignore lint/suspicious/noExplicitAny: the body of any response.
type Response = { status: number; body: any };

interface ReplicaOptions {
  live?: Partial<LiveOptions> | undefined;
  /** Another way to the same database of chat. */
  databaseUrl?: string | undefined;
}

/** The chat service on its own databases, with shortcuts for calling it. */
export async function testChat(live?: Partial<LiveOptions>) {
  const [coreUrl, ownUrl] = await Promise.all([emptyDatabase(), emptyDatabase()]);
  const issuer = await createIssuer();
  const core = createDatabase(coreUrl);
  const empty = createDatabase(ownUrl);
  await Promise.all([migrate(core), migrate(empty, migrationsFolder)]);
  await empty.$client.end();
  await registerConsumer(core, 'chat');
  const config = loadConfig(
    {
      CORE_DATABASE_URL: coreUrl,
      DATABASE_URL: ownUrl,
      PUBLIC_URL: 'https://chat.example.com',
      JWT_ISSUER: ISSUER,
      JWT_PUBLIC_KEY: issuer.publicKeyPem,
      SERVER_KEY_HASHES: createHash('sha256').update(KEY).digest('hex'),
      LOG_LEVEL: 'info',
      CORS_ORIGINS: ORIGIN,
    },
    { ownDatabase: true },
  );

  /** Starts one more service on the same databases. */
  async function start({ live, databaseUrl = ownUrl }: ReplicaOptions = {}) {
    const own = createDatabase(databaseUrl);
    const logs: string[] = [];
    const app = await createApp({
      name: 'chat',
      version: '0.0.0',
      config,
      db: core,
      ownDb: own,
      routes: chatRoutes(core, own, live),
      logStream: { write: (line) => logs.push(line) },
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = app.server.address() as AddressInfo;
    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= app.close().then(() => own.$client.end());
      return closing;
    };
    replicas.push(close);
    // Clients from before this are told to ask for what they missed, which most tests do not expect.
    if (databaseUrl === ownUrl) {
      const isStarted = () => {
        if (!logs.some((line) => line.includes('live_notices_started')))
          throw new Error('No start');
      };
      await vi.waitFor(isStarted, { timeout: 15_000, interval: 5 });
    }
    return {
      app,
      http: app.server as Server,
      own,
      logs,
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      close,
    };
  }
  const replicas: (() => Promise<void>)[] = [];
  const { app, own: db, http, baseUrl, logs } = await start({ live });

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
    baseUrl,
    http,
    logs,
    replica: async (options?: ReplicaOptions) => {
      const { app: _, ...rest } = await start(options);
      return rest;
    },
    issuer,
    ownUrl,
    core,
    db,
    server,
    space,
    /** Ends the connections for notices of every replica. Their last query is one of these two. */
    loseNotices: () =>
      db.$client.query(
        `select pg_terminate_backend(pid) from pg_stat_activity
         where datname = current_database() and pid <> pg_backend_pid()
           and (query ilike 'listen%' or query = 'select 1')`,
      ),
    /** Handles the waiting events of core, as the running service does every second. */
    handleEvents: async () => {
      while (await consumeEvents(core, 'chat', (event: CoreEvent) => handleCoreEvent(event, db)));
    },
    close: async () => {
      await Promise.all(replicas.map((close) => close()));
      await core.$client.end();
    },
  };
}

export type TestChat = Awaited<ReturnType<typeof testChat>>;
