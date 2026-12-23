import { createHash } from 'node:crypto';
import { createDatabase, type Database, migrate } from '@roomtree/core';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { type AppOptions, createApp } from '../src/app.js';
import { type Config, loadConfig } from '../src/config.js';

export const SERVER_KEY = 'test-server-key';

export const baseEnv = {
  CORE_DATABASE_URL: 'postgres://unused',
  PUBLIC_URL: 'https://test.example.com',
  JWT_ISSUER: ISSUER,
  LOG_LEVEL: 'error',
  SERVER_KEY_HASHES: createHash('sha256').update(SERVER_KEY).digest('hex'),
};

export async function migratedDatabase(): Promise<Database> {
  const db = createDatabase(await emptyDatabase());
  await migrate(db);
  return db;
}

type Body = Record<string, unknown>;
type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** An app on its own database, with shortcuts for calling it as a user or as the server. */
export async function testApp(
  overrides: Partial<Omit<AppOptions, 'config'>> & { config?: Partial<Config> } = {},
) {
  const issuer = await createIssuer();
  const db = overrides.db ?? (await migratedDatabase());
  const config = loadConfig({ ...baseEnv, JWT_PUBLIC_KEY: issuer.publicKeyPem });
  const app = await createApp({
    name: 'test',
    version: '1.0.0',
    ...overrides,
    db,
    config: { ...config, ...overrides.config },
  });

  async function call(headers: Record<string, string>, method: Method, url: string, body?: Body) {
    const response = await app.inject({ method, url, headers, ...(body && { payload: body }) });
    return {
      status: response.statusCode,
      headers: response.headers,
      body: response.body ? response.json() : undefined,
    };
  }

  return {
    app,
    db,
    issuer,
    call,
    asServer: (method: Method, url: string, body?: Body) =>
      call({ 'x-roomtree-key': SERVER_KEY }, method, url, body),
    as: async (claims: Body, method: Method, url: string, body?: Body) =>
      call({ authorization: `Bearer ${await issuer.sign(claims)}` }, method, url, body),
    close: async () => {
      await app.close();
      await db.$client.end();
    },
  };
}

export type TestApp = Awaited<ReturnType<typeof testApp>>;
