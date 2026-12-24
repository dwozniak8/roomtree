import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { type Actor, effectiveRole, type Role } from './access.js';
import type { Db } from './db.js';
import { memberships, rooms, users } from './schema.js';

type User = Extract<Actor, { kind: 'user' }>;

export interface UserAccess {
  userId: string;
  /** Effective role, including inherited ones. */
  role: Role;
  /** When the person got a direct role in this very room, or null without one. */
  addedAt: Date | null;
}

/** Those of `userIds` who can read the room. Disabled and deleted users cannot. */
export async function usersWithAccess(
  db: Db,
  roomId: string,
  userIds: string[],
): Promise<UserAccess[]> {
  if (!userIds.length) return [];
  const role = effectiveRole(users.id, rooms);
  const rows = await db
    .select({ userId: users.id, role, addedAt: memberships.addedAt })
    .from(users)
    .innerJoin(rooms, eq(rooms.id, roomId))
    .leftJoin(
      memberships,
      and(
        eq(memberships.roomId, rooms.id),
        eq(memberships.userId, users.id),
        isNotNull(memberships.role),
      ),
    )
    .where(
      and(
        inArray(users.id, userIds),
        isNull(users.disabledAt),
        isNull(users.deletedAt),
        isNotNull(role),
      ),
    );
  return rows as UserAccess[];
}

/** Rooms in the space of the actor in which they have a direct role. */
export async function directRooms(
  db: Db,
  actor: User,
): Promise<{ roomId: string; addedAt: Date }[]> {
  return db
    .select({ roomId: rooms.id, addedAt: memberships.addedAt })
    .from(memberships)
    .innerJoin(rooms, eq(rooms.id, memberships.roomId))
    .where(
      and(
        eq(memberships.userId, actor.userId),
        isNotNull(memberships.role),
        eq(rooms.spaceId, actor.spaceId),
      ),
    );
}

/**
 * Those of `roomIds` that are in the space of the actor and accessible to them. The server can
 * access every room that exists.
 */
export async function accessibleRooms(db: Db, actor: Actor, roomIds: string[]): Promise<string[]> {
  if (!roomIds.length) return [];
  const rows = await db
    .select({ id: rooms.id })
    .from(rooms)
    .where(
      and(
        // One parameter, however many rooms there are.
        sql`${rooms.id} = any(${sql.param(roomIds)}::uuid[])`,
        ...(actor.kind === 'user'
          ? [eq(rooms.spaceId, actor.spaceId), isNotNull(effectiveRole(actor.userId, rooms))]
          : []),
      ),
    );
  return rows.map((row) => row.id);
}
