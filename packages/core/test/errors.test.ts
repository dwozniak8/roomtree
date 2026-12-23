import { afterAll, beforeAll, expect, test } from 'vitest';
import { createDatabase, type Database } from '../src/db.js';
import { isUnavailable, isUnstorableText } from '../src/errors.js';
import { createSpace } from '../src/rooms.js';
import { migratedDatabase } from './helpers.js';

let db: Database;
beforeAll(async () => {
  db = await migratedDatabase();
});
afterAll(() => db.$client.end());

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => expect.fail('expected a failure'),
    (error: unknown) => error,
  );

test('an unreachable database is told apart from a failed query', async () => {
  const down = createDatabase('postgres://nobody@127.0.0.1:1/none');
  expect(isUnavailable(await failure(down.execute('select 1')))).toBe(true);
  expect(isUnavailable(await failure(db.execute('select nonsense')))).toBe(false);
  const killed = db.execute('select pg_terminate_backend(pg_backend_pid())');
  expect(isUnavailable(await failure(killed))).toBe(true);
});

test('text that PostgreSQL cannot store is recognized', async () => {
  const name = await failure(createSpace(db, { name: 'a\0b' }));
  expect(isUnstorableText(name)).toBe(true);
  const metadata = await failure(createSpace(db, { name: 'a', metadata: { key: '\ud800' } }));
  expect(isUnstorableText(metadata)).toBe(true);
});
