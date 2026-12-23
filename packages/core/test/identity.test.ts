import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { resolveIdentity, type TokenClaims } from '../src/identity.js';
import { putMember, removeMember } from '../src/members.js';
import { createChild, createSpace, deleteRoom, getRoom } from '../src/rooms.js';
import { deleteUser, getUser, putUser } from '../src/users.js';
import { migratedPool, server } from './helpers.js';

let pool: Pool;
beforeAll(async () => {
  pool = await migratedPool();
});
afterAll(() => pool.end());

const now = Math.floor(Date.now() / 1000);
const PAST = now - 600;
const FUTURE = now + 600;

function claims(overrides: Partial<TokenClaims>): TokenClaims {
  return { sub: 'ada', name: 'Ada', roomId: 'acme', iat: PAST, ...overrides };
}

test('a token alone creates the user, the space and the membership', async () => {
  const token = claims({ roomId: 'solo', roomName: 'Solo Inc', role: 'member' });
  const { actor, roomId } = await resolveIdentity(pool, token);
  expect(await getRoom(pool, actor, roomId)).toMatchObject({
    name: 'Solo Inc',
    externalId: 'solo',
    type: 'space',
    role: 'member',
  });
  expect(await resolveIdentity(pool, token)).toEqual({ actor, roomId });
});

test('concurrent first requests create one space', async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      resolveIdentity(pool, claims({ sub: `p${i % 4}`, roomId: 'busy', role: 'member' })),
    ),
  );
  expect(new Set(results.map((result) => result.roomId)).size).toBe(1);
});

test('without a role, an unknown room is refused and a known one grants nothing', async () => {
  await expect(resolveIdentity(pool, claims({ roomId: 'typo' }))).rejects.toMatchObject({
    code: 'token_room_not_found',
  });
  const space = await createSpace(pool, { name: 'Known', externalId: 'known' });
  const { actor, roomId } = await resolveIdentity(pool, claims({ roomId: 'known' }));
  expect(roomId).toBe(space.id);
  await expect(getRoom(pool, actor, roomId)).rejects.toMatchObject({ code: 'room_not_found' });
});

test('a starting room below the space limits the token to that space', async () => {
  const space = await createSpace(pool, { name: 'S' });
  const room = await createChild(pool, server, space.id, { name: 'r' });
  const identity = await resolveIdentity(pool, claims({ roomId: room.id, role: 'viewer' }));
  expect(identity).toMatchObject({ roomId: room.id, actor: { spaceId: space.id } });
});

test('the latest role change wins', async () => {
  const old = claims({ sub: 'bob', roomId: 'roles', role: 'member' });
  const { actor, roomId } = await resolveIdentity(pool, old);
  const role = async () => (await getRoom(pool, actor, roomId)).role;

  await putMember(pool, server, roomId, 'bob', 'admin');
  await resolveIdentity(pool, old);
  expect(await role()).toBe('admin');

  await removeMember(pool, server, roomId, 'bob');
  await resolveIdentity(pool, old);
  await expect(role()).rejects.toMatchObject({ code: 'room_not_found' });

  await resolveIdentity(pool, { ...old, iat: FUTURE, role: 'viewer' });
  expect(await role()).toBe('viewer');
});

test('an old token does not recreate a deleted space, a newer one starts empty', async () => {
  const token = claims({ roomId: 'gone', role: 'admin' });
  const { roomId } = await resolveIdentity(pool, token);
  await deleteRoom(pool, server, roomId);
  await expect(resolveIdentity(pool, token)).rejects.toMatchObject({
    code: 'token_room_not_found',
  });
  const again = await resolveIdentity(pool, { ...token, iat: FUTURE });
  expect(again.roomId).not.toBe(roomId);
  await expect(resolveIdentity(pool, { ...token, roomId, iat: FUTURE })).rejects.toMatchObject({
    code: 'token_room_not_found',
  });
});

test('only a newer token updates the profile, and a missing claim clears nothing', async () => {
  const base = claims({ sub: 'eve', roomId: 'profiles', role: 'member' });
  await resolveIdentity(pool, { ...base, name: 'Eve', email: 'eve@example.com' });
  await resolveIdentity(pool, { ...base, name: 'Older', iat: PAST - 60 });
  expect((await getUser(pool, 'eve')).name).toBe('Eve');
  await resolveIdentity(pool, { ...base, name: 'Newer', iat: PAST + 60 });
  expect(await getUser(pool, 'eve')).toMatchObject({ name: 'Newer', email: 'eve@example.com' });
});

test('disabled and deleted users are refused until the server restores them', async () => {
  const token = claims({ sub: 'dan', roomId: 'blocked', role: 'member' });
  await resolveIdentity(pool, token);
  await putUser(pool, 'dan', { name: 'Dan', disabled: true });
  await expect(resolveIdentity(pool, token)).rejects.toMatchObject({ code: 'user_disabled' });
  await deleteUser(pool, 'dan');
  await expect(resolveIdentity(pool, { ...token, iat: FUTURE })).rejects.toMatchObject({
    code: 'user_deleted',
  });
  await putUser(pool, 'dan', { name: 'Dan' });
  const { actor, roomId } = await resolveIdentity(pool, token);
  await expect(getRoom(pool, actor, roomId)).rejects.toMatchObject({ code: 'room_not_found' });
});

test('a user deleted during the request gets no membership', async () => {
  const space = await createSpace(pool, { name: 'Race', externalId: 'race' });
  await resolveIdentity(pool, claims({ sub: 'fay', roomId: 'race' }));
  const tx = await pool.connect();
  await tx.query('begin');
  await tx.query("update users set deleted_at = clock_timestamp() where id = 'fay'");
  const request = resolveIdentity(pool, claims({ sub: 'fay', roomId: 'race', role: 'admin' }));
  const outcome = expect(request).rejects.toMatchObject({ code: 'user_deleted' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  await tx.query('commit');
  tx.release();
  await outcome;
  const { rows } = await pool.query('select 1 from memberships where room_id = $1', [space.id]);
  expect(rows).toEqual([]);
});
