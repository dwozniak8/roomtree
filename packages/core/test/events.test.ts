import { afterEach, beforeEach, expect, test } from 'vitest';
import type { Database } from '../src/db.js';
import { type CoreEvent, consumeEvents, registerConsumer } from '../src/events.js';
import { deleteUser, putUser } from '../src/users.js';
import { migratedDatabase } from './helpers.js';

let db: Database;
beforeEach(async () => {
  db = await migratedDatabase();
});
afterEach(() => db.$client.end());

async function deleteUsers(...ids: string[]) {
  for (const id of ids) {
    await putUser(db, id, { name: id });
    await deleteUser(db, id);
  }
}

function collector() {
  const seen: string[] = [];
  const handle = async (event: CoreEvent) => {
    if (event.type === 'user.deleted') seen.push(event.payload.userId);
  };
  return { seen, handle };
}

test('a new consumer skips old events and then reads in order', async () => {
  await deleteUsers('old');
  await registerConsumer(db, 'chat');
  await deleteUsers('a', 'b');
  await registerConsumer(db, 'chat');
  const { seen, handle } = collector();
  expect(await consumeEvents(db, 'chat', handle)).toBe(2);
  expect(await consumeEvents(db, 'chat', handle)).toBe(0);
  expect(seen).toEqual(['a', 'b']);
});

test('a failure keeps earlier progress and retries the failed event', async () => {
  await registerConsumer(db, 'chat');
  await deleteUsers('a', 'b');
  const { seen, handle } = collector();
  const failOnB = async (event: CoreEvent) => {
    if (event.type === 'user.deleted' && event.payload.userId === 'b') throw new Error('boom');
    await handle(event);
  };
  await expect(consumeEvents(db, 'chat', failOnB)).rejects.toThrow('boom');
  expect(await consumeEvents(db, 'chat', handle)).toBe(1);
  expect(seen).toEqual(['a', 'b']);
});

test('only one replica works at a time', async () => {
  await registerConsumer(db, 'chat');
  await deleteUsers('a');
  let nested = -1;
  await consumeEvents(db, 'chat', async () => {
    nested = await consumeEvents(db, 'chat', async () => {});
  });
  expect(nested).toBe(0);
});

test('concurrent writers never make a cursor skip an event', async () => {
  await registerConsumer(db, 'chat');
  const ids = Array.from({ length: 30 }, (_, i) => `u${i}`);
  for (const id of ids) await putUser(db, id, { name: id });
  const { seen, handle } = collector();
  let writing = true;
  const writes = Promise.all(ids.map((id) => deleteUser(db, id))).finally(() => {
    writing = false;
  });
  while (writing) await consumeEvents(db, 'chat', handle, 3);
  await writes;
  while (await consumeEvents(db, 'chat', handle)) {}
  expect(seen.toSorted()).toEqual(ids.toSorted());
});
