import { createRequire } from 'node:module';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as schema from '../src/schema.js';
import { type TestTasks, testTasks } from './helpers.js';

let chat: TestTasks;
beforeAll(async () => {
  chat = await testTasks();
});
afterAll(() => chat.close());

test('the committed OpenAPI document is up to date', async () => {
  // After a deliberate change of the API, run `pnpm generate`.
  await expect(chat.document()).toMatchFileSnapshot('../../../docs/api/tasks.yaml');
});

test('every schema change has a migration', async () => {
  const require = createRequire(import.meta.url);
  const { entries } = require('../drizzle/meta/_journal.json');
  const latest = String(entries.at(-1).idx).padStart(4, '0');
  const snapshot = require(`../drizzle/meta/${latest}_snapshot.json`);
  const missing = await generateMigration(snapshot, generateDrizzleJson(schema, snapshot.id));
  expect(missing, 'run `pnpm --filter @roomtree/chat db:generate`').toEqual([]);
});
