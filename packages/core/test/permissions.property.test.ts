import * as fc from 'fast-check';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Role } from '../src/access.js';
import type { Database } from '../src/db.js';
import { readableRooms, usersWithAccess } from '../src/lookup.js';
import { putMember, removeMember } from '../src/members.js';
import {
  createChild,
  createSpace,
  deleteRoom,
  getRoom,
  listChildren,
  listEntryRooms,
  updateRoom,
} from '../src/rooms.js';
import { putUser } from '../src/users.js';
import { migratedDatabase, server } from './helpers.js';

const USERS = ['u0', 'u1', 'u2'];
const ORDER: Role[] = ['viewer', 'member', 'admin'];

/** Deliberately naive model: walks up parent links and shares no code with `core`. */
interface ModelRoom {
  id: string;
  parent: ModelRoom | null;
  isPrivate: boolean;
  roles: Map<string, Role>;
}

function modelRole(room: ModelRoom, user: string): Role | null {
  let best = -1;
  for (let at: ModelRoom | null = room; at; at = at.isPrivate ? null : at.parent) {
    const role = at.roles.get(user);
    if (role) best = Math.max(best, ORDER.indexOf(role));
  }
  return ORDER[best] ?? null;
}

function isInside(room: ModelRoom, branch: ModelRoom): boolean {
  for (let at: ModelRoom | null = room; at; at = at.parent) if (at === branch) return true;
  return false;
}

const target = fc.nat({ max: 1000 });
const user = fc.constantFrom(...USERS);
const operation = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({ op: fc.constant('create' as const), target, isPrivate: fc.boolean() }),
  },
  {
    weight: 4,
    arbitrary: fc.record({
      op: fc.constant('put' as const),
      target,
      user,
      role: fc.constantFrom(...ORDER),
    }),
  },
  { weight: 2, arbitrary: fc.record({ op: fc.constant('remove' as const), target, user }) },
  {
    weight: 3,
    arbitrary: fc.record({ op: fc.constant('privacy' as const), target, isPrivate: fc.boolean() }),
  },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('delete' as const), target }) },
);

let db: Database;
beforeAll(async () => {
  db = await migratedDatabase();
  for (const id of USERS) await putUser(db, id, { name: id });
});
afterAll(() => db.$client.end());

test('permissions match the reference model', { timeout: 180_000 }, async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(operation, { minLength: 5, maxLength: 30 }), async (operations) => {
      const space = await createSpace(db, { name: 'space' });
      const root: ModelRoom = { id: space.id, parent: null, isPrivate: false, roles: new Map() };
      let rooms = [root];

      for (const step of operations) {
        const room = rooms[step.target % rooms.length] as ModelRoom;
        if (step.op === 'create') {
          const { isPrivate } = step;
          const { id } = await createChild(db, server, room.id, { name: 'r', isPrivate });
          rooms.push({ id, parent: room, isPrivate, roles: new Map() });
        } else if (step.op === 'put') {
          await putMember(db, server, room.id, step.user, step.role);
          room.roles.set(step.user, step.role);
        } else if (step.op === 'remove') {
          if (!room.roles.delete(step.user)) continue;
          await removeMember(db, server, room.id, step.user);
        } else if (room === root) {
          // A space can be neither private nor deleted here.
        } else if (step.op === 'privacy') {
          await updateRoom(db, server, room.id, { isPrivate: step.isPrivate });
          room.isPrivate = step.isPrivate;
        } else {
          await deleteRoom(db, server, room.id);
          rooms = rooms.filter((other) => !isInside(other, room));
        }
      }

      for (const room of rooms) {
        const found = await usersWithAccess(db, room.id, [...USERS, 'nobody']);
        const expected = USERS.map((userId) => [userId, modelRole(room, userId)] as const);
        expect(new Map(found.map(({ userId, role }) => [userId, role]))).toEqual(
          new Map(expected.filter(([, role]) => role)),
        );
        // Only a role in this very room has a time.
        const direct = found.filter(({ addedAt }) => addedAt).map(({ userId }) => userId);
        expect(direct.toSorted()).toEqual([...room.roles.keys()].toSorted());
      }

      for (const userId of USERS) {
        const actor = { kind: 'user' as const, userId, spaceId: space.id };
        const visible = (room: ModelRoom | null) =>
          room !== null && modelRole(room, userId) !== null;
        for (const room of rooms) {
          const role = modelRole(room, userId);
          if (!role) {
            await expect(getRoom(db, actor, room.id)).rejects.toMatchObject({
              code: 'room_not_found',
            });
            continue;
          }
          expect(await getRoom(db, actor, room.id)).toMatchObject({
            role,
            parentId: visible(room.parent) ? room.parent?.id : null,
          });
          const children = await listChildren(db, actor, room.id);
          expect(children.items.map((child) => child.id).toSorted()).toEqual(
            rooms
              .filter((r) => r.parent === room && visible(r))
              .map((r) => r.id)
              .toSorted(),
          );
        }
        expect((await readableRooms(db, actor)).toSorted()).toEqual(
          rooms
            .filter(visible)
            .map((r) => r.id)
            .toSorted(),
        );
        const entries = await listEntryRooms(db, actor);
        expect(entries.items.map((entry) => entry.id).toSorted()).toEqual(
          rooms
            .filter((r) => visible(r) && !visible(r.parent))
            .map((r) => r.id)
            .toSorted(),
        );
      }
    }),
    { numRuns: 40 },
  );
});
