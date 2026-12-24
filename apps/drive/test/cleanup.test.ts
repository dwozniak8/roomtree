import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError } from '@roomtree/service-kit';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { cleanUp, handleCoreEvent } from '../src/cleanup.js';
import { recording, type TestDrive, testDrive } from './helpers.js';

const { signal } = new AbortController();
const keys = new Set<string>();
let down = false;
/** Objects that the storage never deletes. */
const stuck = new Set<string>();
const deleted: string[] = [];
/** How many deletions the storage was asked for. */
let tried = 0;
let drive: TestDrive;
beforeAll(async () => {
  drive = await testDrive({
    wrap: (storage) => ({
      ...recording(keys)(storage),
      delete: async (key) => {
        tried += 1;
        if (down || stuck.has(key)) throw new HttpError('service_unavailable');
        deleted.push(key);
        await storage.delete(key);
      },
    }),
  });
});
afterAll(() => drive.close());

const usedBytes = async (space: string) =>
  (await drive.server('GET', `/v1/spaces/${space}/usage`)).body.usedBytes;

test('a deleted file frees its space at once and its object with the next cleanup', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member' });
  const kept = await drive.upload(as('ada'), room, 'kept');
  const file = await drive.upload(as('ada'), room, 'gone');
  expect(await usedBytes(space)).toBe(8);
  await as('ada')('DELETE', `/v1/files/${file.id}`);
  expect(await usedBytes(space)).toBe(4);
  await cleanUp(drive.db, drive.storage, signal);
  const { expected, rows, stored, wrongUsage } = await drive.check(keys);
  expect(expected).toHaveLength(1);
  expect([rows, stored, wrongUsage]).toEqual([expected, expected, []]);
  expect(await (await fetch(drive.local(kept.links.download))).text()).toBe('kept');
});

test('while the storage is down, objects wait and events are still handled', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member' });
  for (const content of ['a', 'b']) await drive.upload(as('ada'), room, content);
  await as('ada')('POST', `/v1/rooms/${room}/files`, { name: 'waiting', size: 7 });
  down = true;
  await drive.server('DELETE', `/v1/rooms/${room}`);
  await drive.handleEvents();
  await drive.handleEvents();
  expect(await usedBytes(space)).toBe(0);
  await expect(cleanUp(drive.db, drive.storage, signal)).rejects.toMatchObject({
    code: 'service_unavailable',
  });
  const waiting = sql`select count(*)::int as count from objects where delete_after is not null`;
  expect((await drive.db.execute(waiting)).rows).toEqual([{ count: 2 }]);
  down = false;
  await drive.cleanAll();
  expect((await drive.db.execute(waiting)).rows).toEqual([{ count: 0 }]);
});

test('an object that a file uses is never deleted, whatever its row says', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  const file = await drive.upload(as('ada'), room, 'mine');
  await drive.db.execute(sql`
    update objects set delete_after = now() - interval '1 day'
    where id = (select object_id from files where id = ${file.id})`);
  await cleanUp(drive.db, drive.storage, signal);
  expect(await (await fetch(drive.local(file.links.download))).text()).toBe('mine');
});

test('replicas share the work, also of more than one batch', async () => {
  const ids = Array.from({ length: 250 }, () => randomUUID());
  await drive.storage.put(ids[0] as string, 1, Readable.from([Buffer.from('x')]), signal);
  await drive.db.execute(sql`
    insert into objects select id::uuid, now() from unnest(${sql.param(ids)}::text[]) as id`);
  deleted.length = 0;
  await Promise.all([1, 2, 3].map(() => cleanUp(drive.db, drive.storage, signal)));
  expect(deleted.sort()).toEqual(ids.sort());
  expect(await drive.storage.get(ids[0] as string, undefined, signal)).toBeNull();
});

test('objects that cannot be deleted do not hold up the others, and are tried again', async () => {
  await drive.cleanAll();
  const add = async (count: number, age: string) => {
    const ids = Array.from({ length: count }, () => randomUUID());
    await drive.db.execute(sql`
      insert into objects select id::uuid, now() - ${age}::interval
      from unnest(${sql.param(ids)}::text[]) as id`);
    return ids;
  };
  // More than two batches, and all of them come before the good ones.
  const bad = await add(45, '1 hour');
  const good = await add(100, '1 minute');
  /** Those of the objects above that still have a row. */
  const left = async (condition = sql`true`) => {
    const { rows } = await drive.db.execute<{ id: string }>(sql`
      select id from objects
      where id::text = any(${sql.param([...bad, ...good])}::text[]) and ${condition}`);
    return rows.map(({ id }) => id).sort();
  };
  for (const id of bad) stuck.add(id);
  deleted.length = 0;
  tried = 0;
  const pass = () =>
    expect(cleanUp(drive.db, drive.storage, signal)).rejects.toMatchObject({
      code: 'service_unavailable',
    });
  // When a whole batch fails, the storage is probably down. The pass ends instead of waiting for
  // every other object too, and the next one goes on from there.
  await pass();
  expect(tried).toBe(20);
  await pass();
  expect(tried).toBe(40);
  await pass();
  expect(tried).toBe(145);
  expect(deleted.sort()).toEqual(good.sort());
  expect(await left()).toEqual(bad.sort());
  // They are due again within minutes.
  expect(await left(sql`delete_after between now() and now() + interval '5 minutes'`)).toEqual(bad);
  stuck.clear();
  await drive.cleanAll();
  expect(await left()).toEqual([]);
});

test('a file without content for a day is deleted, and its space is free again', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member' });
  const announce = async () =>
    (await as('ada')('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 10 })).body.id;
  const [old, fresh] = [await announce(), await announce()];
  const uploaded = await drive.upload(as('ada'), room, 'content');
  await drive.db.execute(sql`
    update files set created_at = now() - interval '25 hours' where id in (${old}, ${uploaded.id})`);
  await Promise.all([1, 2].map(() => cleanUp(drive.db, drive.storage, signal)));
  expect((await as('ada')('GET', `/v1/files/${old}`)).status).toBe(404);
  expect((await as('ada')('GET', `/v1/files/${fresh}`)).status).toBe(200);
  expect((await as('ada')('GET', `/v1/files/${uploaded.id}`)).status).toBe(200);
  expect(await usedBytes(space)).toBe(17);
});

test('the files of a deleted user stay with their room', async () => {
  const { room, as } = await drive.space({ ada: 'member', gil: 'member' });
  const file = await drive.upload(as('gil'), room, 'x');
  await drive.server('DELETE', '/v1/users/gil');
  await drive.handleEvents();
  expect((await as('ada')('GET', `/v1/files/${file.id}`)).body.uploaderId).toBe('gil');
});

test('a deleted room refuses a file that was already on its way', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  // Core still has the room, as for a request that checked its access just before the deletion.
  await drive.db.execute(sql`insert into deleted_rooms values (${room})`);
  expect(await as('ada')('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 1 })).toMatchObject({
    status: 404,
    body: { code: 'room_not_found' },
  });
});

/** Handles the deletion of a room that core still has, as for requests that are a moment ahead. */
const deleteRoom = (roomId: string, spaceId: string) =>
  handleCoreEvent({ id: 1n, type: 'room.deleted', payload: { roomId, spaceId } }, drive.db);

async function expectNothingLeft(room: string) {
  const { rows } = await drive.db.execute(sql`
    select id from files where room_id = ${room}
    union all select id from folders where room_id = ${room}`);
  expect(rows).toEqual([]);
  const { expected, rows: known, stored, wrongUsage } = await drive.check(keys);
  expect([known, stored, wrongUsage]).toEqual([expected, expected, []]);
}

test('an upload that ends while its room is being deleted leaves nothing behind', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member' });
  const ada = as('ada');
  const announce = async () =>
    (await ada('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 1 })).body.id;
  const [first, second] = [await announce(), await announce()];
  let deletion: Promise<void> | undefined;
  await drive.db.transaction(async (tx) => {
    await tx.execute(sql`select id from files where id = ${first} for update`);
    deletion = deleteRoom(room, space);
    await sleep(200);
    expect((await drive.send(ada, second, 'x')).status).toBe(200);
  });
  await deletion;
  await expectNothingLeft(room);
});

test('a file and folders that are just being added are deleted with their room', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member' });
  const add = (input: object) =>
    as('ada')('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 1, ...input });
  await add({});
  let added: Promise<{ status: number }>[] = [];
  let deletion: Promise<void> | undefined;
  await drive.db.transaction(async (tx) => {
    // Holds the files back after they have found that the room still exists.
    await tx.execute(sql`select from space_usage where space_id = ${space} for update`);
    added = [add({}), add({})];
    await sleep(200);
    deletion = deleteRoom(room, space);
    await sleep(200);
  });
  expect((await Promise.all(added)).map(({ status }) => status)).toEqual([201, 201]);
  await deletion;
  await expectNothingLeft(room);
  expect((await add({ folderPath: ['a'] })).status).toBe(404);
});
