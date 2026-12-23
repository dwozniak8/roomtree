import { createRequire } from 'node:module';
import { emptyDatabase } from '@roomtree/testing';
import { generateDrizzleJson, generateMigration } from 'drizzle-kit/api';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createDatabase, type Database } from '../src/db.js';
import { getSchemaState, migrate } from '../src/migrate.js';
import * as schema from '../src/schema.js';

let db: Database;
beforeEach(async () => {
  db = createDatabase(await emptyDatabase());
});
afterEach(() => db.$client.end());

test('migrating makes the schema current, and repeating it changes nothing', async () => {
  expect(await getSchemaState(db)).toBe('outdated');
  await migrate(db);
  await migrate(db);
  expect(await getSchemaState(db)).toBe('current');
});

test('a missing or newer migration is recognized', async () => {
  await migrate(db);
  const table = 'drizzle.__drizzle_migrations';
  await db.$client.query(`insert into ${table} (hash, created_at) values ('x', 99999999999999)`);
  expect(await getSchemaState(db)).toBe('newer');
  await db.$client.query(`delete from ${table} where id > 1`);
  expect(await getSchemaState(db)).toBe('outdated');
});

test('every schema change has a migration', async () => {
  const require = createRequire(import.meta.url);
  const { entries } = require('../drizzle/meta/_journal.json');
  const latest = String(entries.at(-1).idx).padStart(4, '0');
  const snapshot = require(`../drizzle/meta/${latest}_snapshot.json`);
  const missing = await generateMigration(snapshot, generateDrizzleJson(schema, snapshot.id));
  expect(missing, 'run `pnpm db:generate`').toEqual([]);
});
