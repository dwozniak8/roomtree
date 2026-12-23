import { createRequire } from 'node:module';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as schema from '../src/schema.js';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

test('the committed OpenAPI document is up to date', async () => {
  // After a deliberate change of the API, run `pnpm generate`.
  const document = chat.app.swagger({ yaml: true });
  await expect(document).toMatchFileSnapshot('../../../docs/api/chat.yaml');
});

test('every schema change has a migration', async () => {
  const require = createRequire(import.meta.url);
  const { entries } = require('../drizzle/meta/_journal.json');
  const latest = String(entries.at(-1).idx).padStart(4, '0');
  const snapshot = require(`../drizzle/meta/${latest}_snapshot.json`);
  const missing = await generateMigration(snapshot, generateDrizzleJson(schema, snapshot.id));
  expect(missing, 'run `pnpm --filter @roomtree/chat db:generate`').toEqual([]);
});
