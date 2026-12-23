import { expect, test } from 'vitest';
import { createPool } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { migrations } from '../src/migrations/index.js';
import { emptyDatabase } from './helpers.js';

test('concurrent starts apply each migration once', async () => {
  const pool = createPool(await emptyDatabase());
  const results = await Promise.all([migrate(pool), migrate(pool), migrate(pool)]);
  expect(results.flatMap((result) => result.applied)).toEqual(migrations.map((m) => m.id));
  await pool.end();
});

test('an older version accepts a newer schema and reports it', async () => {
  const pool = createPool(await emptyDatabase());
  const next = { id: 9999, name: 'future', sql: 'create table future (id integer)' };
  await migrate(pool, [...migrations, next]);
  expect(await migrate(pool)).toEqual({ applied: [], schemaIsNewer: true });
  await pool.end();
});

test('a failing migration leaves nothing behind', async () => {
  const pool = createPool(await emptyDatabase());
  const broken = { id: 1, name: 'broken', sql: 'create table half (id integer); select nope;' };
  await expect(migrate(pool, [broken])).rejects.toThrow();
  const { rows } = await pool.query("select to_regclass('half') as half");
  expect(rows[0].half).toBeNull();
  await pool.end();
});
