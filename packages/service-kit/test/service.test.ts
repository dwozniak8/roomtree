import { createDatabase, listServices, migrate } from '@roomtree/core';
import { createIssuer, emptyDatabase } from '@roomtree/testing';
import { expect, test, vi } from 'vitest';
import { startService } from '../src/service.js';
import { baseEnv } from './helpers.js';

const options = { name: 'chat', version: '1.2.3' };

test('a service refuses to start until the schema is migrated, then joins the directory', async () => {
  const url = await emptyDatabase();
  const { publicKeyPem } = await createIssuer();
  const env = { ...baseEnv, CORE_DATABASE_URL: url, JWT_PUBLIC_KEY: publicKeyPem, PORT: '0' };
  await expect(startService(options, env)).rejects.toThrow(/Run roomtree-core-migrate first/);

  const db = createDatabase(url);
  await migrate(db);
  const service = await startService(options, env);
  const health = await fetch(`http://127.0.0.1:${service.port}/health/ready`);
  expect(health.status).toBe(200);
  await vi.waitFor(async () =>
    expect(await listServices(db)).toEqual([
      { ...options, publicUrl: env.PUBLIC_URL, state: 'available' },
    ]),
  );
  await service.close();
  await expect(fetch(`http://127.0.0.1:${service.port}/health/live`)).rejects.toThrow();
  await db.$client.end();
});

test('invalid configuration stops the service before it connects', async () => {
  await expect(startService(options, {})).rejects.toThrow(/CORE_DATABASE_URL: is required/);
});
