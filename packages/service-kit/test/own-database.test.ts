import { fileURLToPath } from 'node:url';
import { createDatabase, deleteUser, migrate, putUser } from '@roomtree/core';
import { createIssuer, emptyDatabase } from '@roomtree/testing';
import { expect, test, vi } from 'vitest';
import { type ServiceOptions, startService } from '../src/service.js';
import { baseEnv, testApp } from './helpers.js';

const migrationsFolder = fileURLToPath(new URL('./fixtures/migrations', import.meta.url));

/** Writes the ID of every deleted user into its own database. */
const options: ServiceOptions = {
  name: 'chat',
  version: '1.0.0',
  database: { migrationsFolder, migrateCommand: 'roomtree-chat-migrate' },
  routes: (_core, own) => async (app) => {
    app.get('/v1/handled', { config: { access: 'public' } }, async () => {
      const { rows } = await own.$client.query('select user_id from handled order by user_id');
      return rows.map((row) => row.user_id);
    });
  },
  onEvent: async (event, own) => {
    if (event.type !== 'user.deleted') return;
    await own.$client.query('insert into handled values ($1) on conflict do nothing', [
      event.payload.userId,
    ]);
  },
};

test('a service checks its own schema and handles the events of core', async () => {
  const [coreUrl, ownUrl] = await Promise.all([emptyDatabase(), emptyDatabase()]);
  const { publicKeyPem } = await createIssuer();
  const env = {
    ...baseEnv,
    CORE_DATABASE_URL: coreUrl,
    DATABASE_URL: ownUrl,
    JWT_PUBLIC_KEY: publicKeyPem,
    PORT: '0',
  };
  const core = createDatabase(coreUrl);
  const own = createDatabase(ownUrl);
  await migrate(core);
  await expect(startService(options, env)).rejects.toThrow(
    'The chat schema is outdated. Run roomtree-chat-migrate first.',
  );
  await migrate(own, migrationsFolder);

  const replicas = await Promise.all([startService(options, env), startService(options, env)]);
  for (const id of ['ada', 'ben']) {
    await putUser(core, id, { name: id });
    await deleteUser(core, id);
  }
  for (const { port } of replicas) {
    expect((await fetch(`http://127.0.0.1:${port}/health/ready`)).status).toBe(200);
    await vi.waitFor(
      async () => {
        const response = await fetch(`http://127.0.0.1:${port}/v1/handled`);
        expect(await response.json()).toEqual(['ada', 'ben']);
      },
      { timeout: 5_000 },
    );
  }
  await Promise.all(replicas.map((replica) => replica.close()));
  await vi.waitFor(async () => {
    const { rows } = await own.$client.query(
      'select pid from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid()',
    );
    expect(rows).toEqual([]);
  });
  await Promise.all([core.$client.end(), own.$client.end()]);
});

test('readiness fails when only the own database is gone', async () => {
  const ownDb = createDatabase('postgres://ada@127.0.0.1:1/none');
  const kit = await testApp({ ownDb });
  expect(await kit.call({}, 'GET', '/health/ready')).toMatchObject({ status: 503 });
  await kit.close();
  await ownDb.$client.end();
});
