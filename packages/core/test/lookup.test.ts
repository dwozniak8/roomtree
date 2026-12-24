import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Database } from '../src/db.js';
import { resolveIdentity } from '../src/identity.js';
import {
  accessibleRooms,
  directRooms,
  readableRooms,
  roomReaders,
  unwelcomeUsers,
  usersWithAccess,
} from '../src/lookup.js';
import { putMember, removeMember } from '../src/members.js';
import { createChild, createSpace, type Room } from '../src/rooms.js';
import { deleteUser, putUser } from '../src/users.js';
import { as, migratedDatabase, seed, server } from './helpers.js';

let db: Database;
let space: Room;
beforeAll(async () => {
  db = await migratedDatabase();
  space = await seed(db, ['ada', 'ben', 'cleo', 'dan']);
  await putMember(db, server, space.id, 'ada', 'member');
});
afterAll(() => db.$client.end());

async function addedAt(userId: string, roomId: string): Promise<number | undefined> {
  const rooms = await directRooms(db, as(userId, space));
  return rooms.find((room) => room.roomId === roomId)?.addedAt.getTime();
}

test('the time of adding moves only when a person is added again', async () => {
  const { id } = await createChild(db, server, space.id, { name: 'Added' });
  await putMember(db, server, id, 'ben', 'viewer');
  const first = await addedAt('ben', id);
  expect(first).toBeTypeOf('number');
  await putMember(db, server, id, 'ben', 'admin');
  expect(await addedAt('ben', id)).toBe(first);
  await removeMember(db, server, id, 'ben');
  expect(await addedAt('ben', id)).toBeUndefined();
  await putMember(db, server, id, 'ben', 'viewer');
  expect(await addedAt('ben', id)).toBeGreaterThan(first as number);
});

test('a newer token with a role does not move the time of adding', async () => {
  const iat = Math.floor(Date.now() / 1000) - 60;
  const claims = { sub: 'eve', name: 'Eve', roomId: 'tokens', role: 'member', iat } as const;
  const { actor, roomId } = await resolveIdentity(db, claims);
  const [before] = await directRooms(db, actor);
  expect(before).toMatchObject({ roomId });
  await resolveIdentity(db, { ...claims, iat: iat + 30 });
  expect(await directRooms(db, actor)).toEqual([before]);
});

test('only people with access to the room are found', async () => {
  const child = await createChild(db, server, space.id, { name: 'Child' });
  const closed = await createChild(db, server, space.id, { name: 'Closed', isPrivate: true });
  await putMember(db, server, child.id, 'ben', 'viewer');
  const everyone = ['ada', 'ben', 'cleo', 'nobody'];
  const found = await usersWithAccess(db, child.id, everyone);
  expect(found.map(({ userId, role, addedAt: at }) => [userId, role, at !== null]).sort()).toEqual([
    ['ada', 'member', false],
    ['ben', 'viewer', true],
  ]);
  expect(await usersWithAccess(db, closed.id, everyone)).toEqual([]);
  expect(await usersWithAccess(db, child.id, [])).toEqual([]);
});

test('disabled and deleted people have no access', async () => {
  const { id } = await createChild(db, server, space.id, { name: 'Gone' });
  await putMember(db, server, id, 'cleo', 'member');
  await putMember(db, server, id, 'dan', 'member');
  await putUser(db, 'cleo', { name: 'cleo', disabled: true });
  await deleteUser(db, 'dan');
  expect(await usersWithAccess(db, id, ['cleo', 'dan'])).toEqual([]);
  const all = ['ada', 'cleo', 'dan', 'nobody'];
  expect((await unwelcomeUsers(db, all)).toSorted()).toEqual(['cleo', 'dan', 'nobody']);
  expect(await unwelcomeUsers(db, [])).toEqual([]);
});

test('only accessible rooms in the space of the token are found', async () => {
  const child = await createChild(db, server, space.id, { name: 'Open' });
  const closed = await createChild(db, server, space.id, { name: 'Shut', isPrivate: true });
  const other = await createSpace(db, { name: 'Other' });
  await putMember(db, server, other.id, 'ada', 'admin');
  const ids = [child.id, closed.id, other.id];
  expect(await accessibleRooms(db, as('ada', space), ids)).toEqual([child.id]);
  const readable = await readableRooms(db, as('ada', space));
  expect(readable).toContain(child.id);
  expect(readable).not.toContain(closed.id);
  // Ada is an admin there, but her token is for this space.
  expect(readable).not.toContain(other.id);
  // The server sees every room that exists.
  const missing = '019b0000-0000-7000-8000-000000000000';
  const found = await accessibleRooms(db, server, [...ids, missing]);
  expect(found.sort()).toEqual([...ids].sort());
  expect(await directRooms(db, as('ada', space))).toEqual([
    { roomId: space.id, addedAt: expect.any(Date) },
  ]);
});

test('the readers of a room come with its space, and a missing room has none', async () => {
  const { id } = await createChild(db, server, space.id, { name: 'Readers' });
  expect(await roomReaders(db, id, ['ada', 'nobody'])).toEqual({
    spaceId: space.id,
    readers: [{ userId: 'ada', role: 'member', addedAt: null }],
  });
  expect(await roomReaders(db, id, [])).toEqual({ spaceId: space.id, readers: [] });
  expect(await roomReaders(db, '019b0000-0000-7000-8000-000000000000', ['ada'])).toBeUndefined();
});
