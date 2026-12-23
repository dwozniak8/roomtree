import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Database } from '../src/db.js';
import { putMember } from '../src/members.js';
import {
  createChild,
  createSpace,
  deleteRoom,
  getRoom,
  listChildren,
  listEntryRooms,
  listSpaces,
  type Room,
  updateRoom,
} from '../src/rooms.js';
import { as, migratedDatabase, seed, server } from './helpers.js';

let db: Database;
let space: Room;
beforeAll(async () => {
  db = await migratedDatabase();
  space = await seed(db, ['ada', 'ben', 'cat', 'out']);
  await putMember(db, server, space.id, 'ada', 'admin');
  await putMember(db, server, space.id, 'ben', 'member');
  await putMember(db, server, space.id, 'cat', 'viewer');
});
afterAll(() => db.$client.end());

const names = (page: { items: Room[] }) => page.items.map((room) => room.name);

describe('reading', () => {
  test('access is inherited at any depth but never goes up', async () => {
    let room = space;
    for (let depth = 0; depth < 40; depth++) {
      room = await createChild(db, server, room.id, { name: `d${depth}` });
    }
    expect((await getRoom(db, as('cat', space), room.id)).role).toBe('viewer');
    await putMember(db, server, room.id, 'out', 'member');
    const out = as('out', space) as Extract<ReturnType<typeof as>, { kind: 'user' }>;
    const seen = await getRoom(db, out, room.id);
    expect(seen).toMatchObject({ role: 'member', parentId: null });
    expect(names(await listEntryRooms(db, out))).toEqual(['d39']);
    await expect(getRoom(db, out, space.id)).rejects.toMatchObject({ code: 'room_not_found' });
  });

  test('missing, malformed and foreign rooms look the same', async () => {
    const other = await createSpace(db, { name: 'Other' });
    await putMember(db, server, other.id, 'ada', 'admin');
    for (const id of [other.id, 'nope', '0193f1c2-0000-7000-8000-000000000000']) {
      await expect(getRoom(db, as('ada', space), id)).rejects.toMatchObject({
        code: 'room_not_found',
      });
    }
  });

  test('children are paged and hide private rooms', async () => {
    const parent = await createChild(db, server, space.id, { name: 'paged' });
    for (const name of ['a', 'b', 'c']) await createChild(db, server, parent.id, { name });
    await createChild(db, server, parent.id, { name: 'hidden', isPrivate: true });
    const ada = as('ada', space);
    const first = await listChildren(db, ada, parent.id, { limit: 2 });
    expect(names(first)).toEqual(['a', 'b']);
    const second = await listChildren(db, ada, parent.id, {
      limit: 2,
      cursor: first.nextCursor ?? undefined,
    });
    expect(names(second)).toEqual(['c']);
    expect(second.nextCursor).toBeNull();
    expect(names(await listChildren(db, server, parent.id))).toContain('hidden');
  });
});

describe('spaces', () => {
  test('external IDs are unique and searchable', async () => {
    await createSpace(db, { name: 'Acme', externalId: 'acme' });
    await expect(createSpace(db, { name: 'X', externalId: 'acme' })).rejects.toMatchObject({
      code: 'external_id_conflict',
    });
    expect(names(await listSpaces(db, { externalId: 'acme' }))).toEqual(['Acme']);
  });
});

describe('creating', () => {
  test('members create rooms and become their admin; viewers cannot', async () => {
    const room = await createChild(db, as('ben', space), space.id, { name: 'r', type: 'thread' });
    expect(room).toMatchObject({ role: 'admin', type: 'thread', parentId: space.id });
    await expect(createChild(db, as('cat', space), space.id, { name: 'r' })).rejects.toMatchObject({
      code: 'insufficient_role',
    });
  });

  test('a one-to-one conversation takes a single call', async () => {
    const room = await createChild(db, as('ben', space), space.id, {
      name: 'dm',
      isPrivate: true,
      members: [
        { userId: 'cat', role: 'member' },
        { userId: 'ben', role: 'viewer' },
      ],
    });
    expect(room.role).toBe('admin');
    expect((await getRoom(db, as('cat', space), room.id)).role).toBe('member');
    await expect(getRoom(db, as('ada', space), room.id)).rejects.toMatchObject({
      code: 'room_not_found',
    });
  });

  test('a failed member rolls the room back', async () => {
    const attempt = createChild(db, as('ben', space), space.id, {
      name: 'rolled-back',
      members: [{ userId: 'ghost', role: 'member' }],
    });
    await expect(attempt).rejects.toMatchObject({ code: 'user_not_in_space' });
    expect(names(await listChildren(db, server, space.id))).not.toContain('rolled-back');
  });

  test('only the server sets external IDs, and metadata is limited', async () => {
    await expect(
      createChild(db, as('ada', space), space.id, { name: 'r', externalId: 'x' }),
    ).rejects.toMatchObject({ code: 'external_id_not_allowed' });
    await expect(
      createChild(db, server, space.id, { name: 'r', metadata: { x: 'y'.repeat(16_384) } }),
    ).rejects.toMatchObject({ code: 'metadata_too_large' });
  });

  test('metadata too deeply nested to serialize is too large', async () => {
    const metadata = JSON.parse(`{"a":${'['.repeat(100_000)}${']'.repeat(100_000)}}`);
    await expect(createChild(db, server, space.id, { name: 'r', metadata })).rejects.toMatchObject({
      code: 'metadata_too_large',
    });
  });
});

describe('updating', () => {
  test('closing a room keeps its editor in and shuts others out, reopening restores them', async () => {
    const room = await createChild(db, server, space.id, { name: 'r' });
    const child = await createChild(db, server, room.id, { name: 'child' });
    const closed = await updateRoom(db, as('ada', space), room.id, { isPrivate: true });
    expect(closed).toMatchObject({ isPrivate: true, role: 'admin' });
    expect((await getRoom(db, as('ada', space), child.id)).role).toBe('admin');
    await expect(getRoom(db, as('ben', space), child.id)).rejects.toMatchObject({
      code: 'room_not_found',
    });
    await updateRoom(db, as('ada', space), room.id, { isPrivate: false });
    expect((await getRoom(db, as('ben', space), child.id)).role).toBe('member');
  });

  test('a space cannot be private', async () => {
    await expect(updateRoom(db, server, space.id, { isPrivate: true })).rejects.toMatchObject({
      code: 'space_cannot_be_private',
    });
  });

  test('omitted fields stay unchanged', async () => {
    const room = await createChild(db, server, space.id, { name: 'r', metadata: { a: 1 } });
    const updated = await updateRoom(db, server, room.id, { name: 'renamed' });
    expect(updated).toMatchObject({ name: 'renamed', metadata: { a: 1 } });
  });

  test('concurrent renames of a space do not deadlock', async () => {
    const target = await createSpace(db, { name: 'busy' });
    for (let round = 0; round < 10; round++) {
      await Promise.all(
        Array.from({ length: 8 }, (_, i) => updateRoom(db, server, target.id, { name: `n${i}` })),
      );
    }
  });
});

describe('deleting', () => {
  test('removes the branch and records one event per room', async () => {
    const room = await createChild(db, server, space.id, { name: 'r' });
    const child = await createChild(db, server, room.id, { name: 'child' });
    await deleteRoom(db, as('ada', space), room.id);
    await expect(getRoom(db, server, child.id)).rejects.toMatchObject({ code: 'room_not_found' });
    const { rows } = await db.$client.query(
      "select payload->>'roomId' as id from events where payload->>'roomId' = any ($1)",
      [[room.id, child.id]],
    );
    expect(rows.map((row) => row.id).toSorted()).toEqual([room.id, child.id].toSorted());
  });

  test('a user cannot delete hidden rooms or a space, the server can', async () => {
    const room = await createChild(db, server, space.id, { name: 'r' });
    await createChild(db, server, room.id, { name: 'hidden', isPrivate: true });
    const ada = as('ada', space);
    await expect(deleteRoom(db, ada, room.id)).rejects.toMatchObject({
      code: 'contains_private_rooms',
    });
    await expect(deleteRoom(db, ada, space.id)).rejects.toMatchObject({
      code: 'insufficient_role',
    });
    await deleteRoom(db, server, room.id);
  });

  test('concurrent creation, privacy changes and deletion keep the tree consistent', async () => {
    for (let round = 0; round < 10; round++) {
      const room = await createChild(db, server, space.id, { name: 'r' });
      await Promise.allSettled([
        ...Array.from({ length: 5 }, () => createChild(db, server, room.id, { name: 'c' })),
        updateRoom(db, server, room.id, { isPrivate: true }),
        ...Array.from({ length: 5 }, () => createChild(db, server, room.id, { name: 'c' })),
        ...(round % 2 ? [deleteRoom(db, server, room.id)] : []),
      ]);
      const { rows } = await db.$client.query(
        'select access_root_id from rooms where path @> array[$1::uuid]',
        [room.id],
      );
      if (round % 2) expect(rows).toEqual([]);
      else expect(new Set(rows.map((row) => row.access_root_id))).toEqual(new Set([room.id]));
    }
  });
});
