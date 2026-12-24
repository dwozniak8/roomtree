import { createRequire } from 'node:module';
import { Ajv } from 'ajv';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { parse } from 'yaml';
import type * as Sdk from '../../../packages/sdk/src/live-protocol.js';
import type { ClientMessage, ServerMessage } from '../src/live/protocol.js';
import * as schema from '../src/schema.js';
import { asyncApi } from './async-api.js';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

test('the committed OpenAPI document is up to date', async () => {
  // After a deliberate change of the API, run `pnpm generate`.
  await expect(chat.document()).toMatchFileSnapshot('../../../docs/api/chat.yaml');
});

test('the committed AsyncAPI document is valid and up to date', async () => {
  const document = asyncApi();
  const require = createRequire(import.meta.url);
  const schema = require('@asyncapi/specs/schemas/3.0.0-without-$id.json');
  const ajv = new Ajv({ strict: false, validateFormats: false });
  // The schema of the document refers to this one.
  ajv.addMetaSchema(require('ajv/dist/refs/json-schema-draft-07.json'), 'draft-07');
  const isValid = ajv.validate(schema, parse(document));
  expect(ajv.errors).toBeNull();
  expect(isValid).toBe(true);
  await expect(document).toMatchFileSnapshot('../../../docs/api/chat-live.yaml');
});

test('the SDK knows the messages of the live connection', () => {
  // `pnpm typecheck` compares them.
  type Same<A, B> = [A, B] extends [B, A] ? true : false;
  const server: Same<ServerMessage, Sdk.ServerMessage> = true;
  const client: Same<ClientMessage, Sdk.ClientMessage> = true;
  expect([server, client]).toEqual([true, true]);
});

test('every schema change has a migration', async () => {
  const require = createRequire(import.meta.url);
  const { entries } = require('../drizzle/meta/_journal.json');
  const latest = String(entries.at(-1).idx).padStart(4, '0');
  const snapshot = require(`../drizzle/meta/${latest}_snapshot.json`);
  const missing = await generateMigration(snapshot, generateDrizzleJson(schema, snapshot.id));
  expect(missing, 'run `pnpm --filter @roomtree/chat db:generate`').toEqual([]);
});
