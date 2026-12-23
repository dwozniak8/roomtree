import { sql } from 'drizzle-orm';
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

/** Resolves once the backend is no longer in pg_stat_activity. */
async function untilBackendGone(pid: number): Promise<void> {
  for (;;) {
    const { rows } = await db.execute(sql`select 1 from pg_stat_activity where pid = ${pid}`);
    if (rows.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Resolves once the backend is running a statement. */
async function untilRunning(pid: number): Promise<void> {
  for (;;) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where pid = ${pid} and state = 'active'`,
    );
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('a connection lost between two statements of a transaction is unavailable', async () => {
  const error = await failure(
    db.transaction(async (tx) => {
      const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`);
      const pid = Number(rows[0]?.pid);
      await db.execute(sql`select pg_terminate_backend(${pid})`);
      await untilBackendGone(pid);
      await tx.execute(sql`select 1`);
    }),
  );
  expect(isUnavailable(error)).toBe(true);
});

test('a connection lost during a statement of a transaction is unavailable', async () => {
  const error = await failure(
    db.transaction(async (tx) => {
      const { rows } = await tx.execute(sql`select pg_backend_pid() as pid`);
      const pid = Number(rows[0]?.pid);
      // drizzle runs a query only when it is awaited or then-ed, so start it through a promise.
      const sleeping = Promise.resolve(tx.execute(sql`select pg_sleep(30)`));
      sleeping.catch(() => {});
      await untilRunning(pid);
      await db.execute(sql`select pg_terminate_backend(${pid})`);
      await sleeping;
    }),
  );
  expect(isUnavailable(error)).toBe(true);
});
