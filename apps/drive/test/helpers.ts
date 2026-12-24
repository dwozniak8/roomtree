import { createHash, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { consumeEvents, createDatabase, migrate, registerConsumer } from '@roomtree/core';
import { createApp, loadConfig } from '@roomtree/service-kit';
import { createIssuer, emptyDatabase, ISSUER, type Issuer } from '@roomtree/testing';
import { sql } from 'drizzle-orm';
import { inject } from 'vitest';
import { cleanUp, handleCoreEvent } from '../src/cleanup.js';
import { driveVariables } from '../src/config.js';
import { connect } from '../src/connect.js';
import { migrationsFolder } from '../src/migrations.js';
import { driveRoutes } from '../src/routes.js';
import type { Storage } from '../src/storage.js';

export const KEY = 'test-server-key';

export type Method = 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
// biome-ignore lint/suspicious/noExplicitAny: the body of any response.
export type Response = { status: number; body: any };
export type Call = (method: Method, url: string, body?: object) => Promise<Response>;

type Content = string | Buffer | ReadableStream;

export const sha256 = (content: string | Buffer) =>
  createHash('sha256').update(content).digest('hex');

/** What the services of one installation have in common. */
export interface Installation {
  coreUrl: string;
  issuer: Issuer;
}

export interface TestOptions {
  env?: NodeJS.ProcessEnv;
  /** Puts something between drive and the storage. */
  wrap?: (storage: Storage) => Storage;
  idleMs?: number;
  /** Replaces the time after which the server closes a silent connection. */
  connectionTimeoutMs?: number;
}

/** The environment of a drive with new, migrated databases and its own bucket. */
export async function driveEnvironment(env: NodeJS.ProcessEnv = {}) {
  const [coreUrl, ownUrl] = await Promise.all([emptyDatabase(), emptyDatabase()]);
  const issuer: Issuer = await createIssuer();
  const core = createDatabase(coreUrl);
  const db = createDatabase(ownUrl);
  await Promise.all([migrate(core), migrate(db, migrationsFolder)]);
  await registerConsumer(core, 'drive');
  const storage = inject('storage');
  const variables: NodeJS.ProcessEnv = {
    CORE_DATABASE_URL: coreUrl,
    DATABASE_URL: ownUrl,
    PUBLIC_URL: 'https://drive.example.com',
    JWT_ISSUER: ISSUER,
    JWT_PUBLIC_KEY: issuer.publicKeyPem,
    SERVER_KEY_HASHES: createHash('sha256').update(KEY).digest('hex'),
    LOG_LEVEL: 'info',
    S3_ENDPOINT: storage.endpoint,
    S3_ACCESS_KEY_ID: storage.accessKeyId,
    S3_SECRET_ACCESS_KEY: storage.secretAccessKey,
    S3_BUCKET: `test-${randomUUID()}`,
    ...env,
  };
  const installation: Installation = { coreUrl, issuer };
  return { variables, core, db, issuer, installation };
}

/** The drive service on its own databases and bucket, with shortcuts for calling it. */
export async function testDrive({
  env,
  wrap = (storage) => storage,
  idleMs,
  connectionTimeoutMs,
}: TestOptions = {}) {
  const { variables, core, db, issuer, installation } = await driveEnvironment(env);
  const config = loadConfig(variables, { ownDatabase: true, variables: driveVariables });
  const connected = await connect(config);
  const storage = wrap(connected.storage);
  const logs: string[] = [];
  const app = await createApp({
    name: 'drive',
    version: '0.0.0',
    config,
    db: core,
    ownDb: db,
    routes: driveRoutes(core, db, { ...connected, storage }, { idleMs }),
    logStream: { write: (line) => logs.push(line) },
  });
  if (connectionTimeoutMs !== undefined) app.server.timeout = connectionTimeoutMs;
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as AddressInfo;
  const origin = `http://127.0.0.1:${port}`;

  /** The address of the test server for a link that drive gave out. */
  const local = (link: string) => link.replace('https://drive.example.com', origin);

  async function call(
    headers: Record<string, string>,
    method: Method,
    url: string,
    body?: object,
  ): Promise<Response> {
    const response = await fetch(origin + url, {
      method,
      headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }

  const serverHeaders = { 'x-roomtree-key': KEY };
  const server: Call = (method, url, body) => call(serverHeaders, method, url, body);

  /** A person whose tokens are limited to the space `externalId`. */
  function person(sub: string, externalId: string) {
    const headers = async () => ({
      authorization: `Bearer ${await issuer.sign({ sub, name: sub, roomId: externalId })}`,
    });
    const request: Call = async (method, url, body) => call(await headers(), method, url, body);
    return Object.assign(request, { headers });
  }
  type Person = ReturnType<typeof person>;

  async function send(who: Person | 'server', id: string, content: Content, init?: RequestInit) {
    const headers = who === 'server' ? serverHeaders : await who.headers();
    const response = await fetch(`${origin}/v1/files/${id}/content`, {
      method: 'PUT',
      body: content as RequestInit['body'] & {},
      ...init,
      headers: { ...headers, ...(init?.headers as Record<string, string>) },
    });
    return { status: response.status, body: await response.json() } as Response;
  }

  /** Announces a file and sends its content. */
  async function upload(who: Person, room: string, content: string | Buffer, input: object = {}) {
    const size = Buffer.byteLength(content);
    const announced = await who('POST', `/v1/rooms/${room}/files`, {
      name: 'notes.txt',
      size,
      ...input,
    });
    if (announced.status !== 201) throw new Error(JSON.stringify(announced));
    const sent = await send(who, announced.body.id, content);
    if (sent.status !== 200) throw new Error(JSON.stringify(sent));
    return sent.body;
  }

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
    };
  }

  const cleanAll = async () => {
    await db.execute(sql`update objects set delete_after = now() where delete_after is not null`);
    await cleanUp(db, storage, new AbortController().signal);
  };

  return {
    /** The OpenAPI document as YAML. */
    document: () => app.swagger({ yaml: true }),
    /** For another service, which then has the same people and rooms. */
    installation,
    port,
    db,
    core,
    storage,
    logs,
    origin,
    local,
    server,
    space,
    person,
    send,
    upload,
    /** Handles the waiting events of core, as the running service does every second. */
    handleEvents: async () => {
      while (await consumeEvents(core, 'drive', (event) => handleCoreEvent(event, db)));
    },
    /** Runs the cleanup as if the time of every unused object had come. */
    cleanAll,
    /**
     * What must hold after any mixture of successes and failures: once the unused objects are
     * cleaned up, only those of the files are left, and the used space is the sum of the sizes.
     */
    check: async (written: Iterable<string>) => {
      await cleanAll();
      const used = await db.execute<{ id: string }>(
        sql`select object_id as id from files where object_id is not null`,
      );
      const rows = await db.execute<{ id: string }>(sql`select id from objects`);
      const expected = used.rows.map(({ id }) => id).sort();
      const stored: string[] = [];
      for (const key of written) {
        const body = await storage.get(key, undefined, new AbortController().signal);
        if (!body) continue;
        body.on('error', () => {}).destroy();
        stored.push(key);
      }
      const wrong = await db.execute(sql`
        select u.space_id from space_usage u
        left join files f on f.space_id = u.space_id
        group by u.space_id having u.used_bytes <> coalesce(sum(f.size), 0)`);
      return {
        expected,
        rows: rows.rows.map(({ id }) => id).sort(),
        stored: stored.sort(),
        wrongUsage: wrong.rows,
      };
    },
    close: async () => {
      await app.close();
      await Promise.all([core.$client.end(), db.$client.end()]);
    },
  };
}

export type TestDrive = Awaited<ReturnType<typeof testDrive>>;

/** Remembers every key that was ever written, to find what is left behind. */
export function recording(keys: Set<string>) {
  return (storage: Storage): Storage => ({
    ...storage,
    put: (key, ...rest) => {
      keys.add(key);
      return storage.put(key, ...rest);
    },
  });
}
