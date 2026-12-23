import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { listMembers, putMember, removeMember } from '../src/members.js';
import { createChild, getRoom, type Room } from '../src/rooms.js';
import { putUser } from '../src/users.js';
import { as, migratedPool, seed, server } from './helpers.js';

let pool: Pool;
let space: Room;
beforeAll(async () => {
  pool = await migratedPool();
  space = await seed(pool, ['ada', 'ben', 'stranger']);
  await putUser(pool, 'ben', { name: 'Ben', email: 'ben@example.com' });
  await putMember(pool, server, space.id, 'ada', 'admin');
  await putMember(pool, server, space.id, 'ben', 'viewer');
});
afterAll(() => pool.end());

test('lists direct and inherited roles, with email only for the server', async () => {
  const room = await createChild(pool, server, space.id, { name: 'r' });
  await putMember(pool, server, room.id, 'ben', 'member');
  const { items } = await listMembers(pool, as('ben', space), room.id);
  expect(items).toEqual([
    { userId: 'ada', name: 'ada', avatarUrl: null, role: 'admin', directRole: null },
    { userId: 'ben', name: 'Ben', avatarUrl: null, role: 'member', directRole: 'member' },
  ]);
  const page = await listMembers(pool, server, room.id, { limit: 1, cursor: 'ada' });
  expect(page.items[0]?.email).toBe('ben@example.com');
});

test('unknown people and people outside the space look the same to an admin', async () => {
  for (const id of ['stranger', 'ghost']) {
    await expect(putMember(pool, as('ada', space), space.id, id, 'member')).rejects.toMatchObject({
      code: 'user_not_in_space',
    });
  }
  await expect(putMember(pool, server, space.id, 'ghost', 'member')).rejects.toMatchObject({
    code: 'user_not_found',
  });
});

test('only admins manage members', async () => {
  await expect(putMember(pool, as('ben', space), space.id, 'ben', 'admin')).rejects.toMatchObject({
    code: 'insufficient_role',
  });
  await expect(removeMember(pool, as('ben', space), space.id, 'ada')).rejects.toMatchObject({
    code: 'insufficient_role',
  });
});

test('removal takes effect at once and does not touch inherited access', async () => {
  const room = await createChild(pool, server, space.id, { name: 'r', isPrivate: true });
  await putMember(pool, server, room.id, 'ben', 'member');
  await removeMember(pool, server, room.id, 'ben');
  await expect(getRoom(pool, as('ben', space), room.id)).rejects.toMatchObject({
    code: 'room_not_found',
  });
  const open = await createChild(pool, server, space.id, { name: 'open' });
  await expect(removeMember(pool, server, open.id, 'ben')).rejects.toMatchObject({
    code: 'membership_not_found',
  });
});
