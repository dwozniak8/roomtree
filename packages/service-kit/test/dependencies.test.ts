import { fileURLToPath } from 'node:url';
import { createDatabase, migrate } from '@roomtree/core';
import { createIssuer, emptyDatabase } from '@roomtree/testing';
import { beforeAll, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { StartupError } from '../src/config.js';
import { startService } from '../src/service.js';
import { baseEnv } from './helpers.js';

const migrationsFolder = fileURLToPath(new URL('./fixtures/migrations', import.meta.url));

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const [coreUrl, ownUrl] = await Promise.all([emptyDatabase(), emptyDatabase()]);
  const core = createDatabase(coreUrl);
  const own = createDatabase(ownUrl);
  await Promise.all([migrate(core), migrate(own, migrationsFolder)]);
  await Promise.all([core.$client.end(), own.$client.end()]);
  env = {
    ...baseEnv,
    CORE_DATABASE_URL: coreUrl,
    DATABASE_URL: ownUrl,
    JWT_PUBLIC_KEY: (await createIssuer()).publicKeyPem,
    PORT: '0',
  };
});

const database = { migrationsFolder, migrateCommand: 'roomtree-drive-migrate' };
const common = {
  name: 'drive',
  version: '1.0.0',
  variables: z.object({ GREETING: z.string('is required') }),
  onEvent: async () => {},
};

test('a service connects to its dependencies, and gives them to its routes and task', async () => {
  const seen: string[] = [];
  const signals: AbortSignal[] = [];
  const service = await startService(
    {
      ...common,
      database,
      connect: async (config) => ({ text: `${config.own.GREETING} ${config.publicUrl}` }),
      routes: (_core, _own, greeting) => async (app) => {
        app.get('/v1/greeting', { config: { access: 'public' } }, async () => greeting);
      },
      task: {
        intervalMs: 10,
        run: async (own, greeting, signal) => {
          await own.$client.query('select 1');
          seen.push(greeting.text);
          signals.push(signal);
          if (seen.length === 1) throw new Error('fails once');
        },
      },
    },
    { ...env, GREETING: 'hello', LOG_LEVEL: 'silent' },
  );
  const text = `hello ${baseEnv.PUBLIC_URL}`;
  const response = await fetch(`http://127.0.0.1:${service.port}/v1/greeting`);
  expect(await response.json()).toEqual({ text });
  // It runs again, also after a failure.
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(2));
  expect(new Set(seen)).toEqual(new Set([text]));
  await service.close();
  expect(signals.at(-1)?.aborted).toBe(true);
  const { length } = seen;
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(seen).toHaveLength(length);
});

test('a dependency that cannot be used stops the service before it listens', async () => {
  let opened = false;
  const started = startService(
    {
      ...common,
      database,
      connect: async () => {
        throw new StartupError('The storage refused the credentials');
      },
      routes: () => async () => {
        opened = true;
      },
    },
    { ...env, GREETING: 'hello' },
  );
  await expect(started).rejects.toThrow('The storage refused the credentials');
  expect(opened).toBe(false);
});
