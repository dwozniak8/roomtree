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
  return (await roomReaders(db, roomId, userIds))?.readers ?? [];
}

/** The same, with the space of the room. Undefined when there is no such room. */
export async function roomReaders(
  db: Db,
  roomId: string,
  userIds: string[],
): Promise<{ spaceId: string; readers: UserAccess[] } | undefined> {
  // The rule of `effective_role`, for one room and many people: the roles that count are in the
  // rooms from the nearest private one down.
  const { rows } = await db.execute<{
    space_id: string;
    user_id: string | null;
    role: Role;
    added_at: Date | null;
  }>(sql`
    select r.space_id, a.user_id, a.role, a.added_at
    from ${rooms} r
    left join lateral (
      select m.user_id, max(m.role) as role,
        max(m.added_at) filter (where m.room_id = r.id) as added_at
      from ${memberships} m join ${users} u on u.id = m.user_id
      where m.room_id = any (r.path[array_position(r.path, r.access_root_id):])
        and m.user_id = any (${sql.param(userIds)}::text[]) and m.role is not null
        and u.disabled_at is null and u.deleted_at is null
      group by m.user_id
    ) a on true
    where r.id = ${roomId}`);
  const [first] = rows;
  if (!first) return undefined;
  const readers = rows.flatMap(({ user_id: userId, role, added_at: addedAt }) =>
    userId === null ? [] : { userId, role, addedAt: addedAt && new Date(addedAt) },
  );
  return { spaceId: first.space_id, readers };
}

/** Those of `userIds` who may not use anything: they are disabled, deleted or unknown. */
export async function unwelcomeUsers(db: Db, userIds: string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const welcome = await db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, userIds), isNull(users.disabledAt), isNull(users.deletedAt)));
  const ids = new Set(welcome.map(({ id }) => id));
  return userIds.filter((id) => !ids.has(id));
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
 * All rooms in the space of the actor that they can read. A service that searches in many rooms
 * asks for them first and searches only there: an answer that depends on other rooms, if only in
 * its time, tells what is hidden in them.
 */
export async function readableRooms(db: Db, actor: User): Promise<string[]> {
  const own = sql`array(
    select ${memberships.roomId} from ${memberships}
    where ${memberships.userId} = ${actor.userId} and ${memberships.role} is not null
  )`;
  const rows = await db
    .select({ id: rooms.id })
    .from(rooms)
    .where(
      and(
        eq(rooms.spaceId, actor.spaceId),
        // Everything below a room with a direct role, from the index.
        sql`${rooms.path} && ${own}`,
        // The rule of `effective_role`, without its call for every room: a role counts only from
        // the nearest private room down.
        sql`${rooms.path}[array_position(${rooms.path}, ${rooms.accessRootId}):] && ${own}`,
      ),
    );
  return rows.map((row) => row.id);
}

/**
 * Those of `roomIds` that are in the space of the actor and accessible to them. The server can
 * access every room that exists.
 */
export async function accessibleRooms(db: Db, actor: Actor, roomIds: string[]): Promise<string[]> {
  if (!roomIds.length) return [];
  const isAccessible =
    actor.kind === 'user'
      ? and(eq(rooms.spaceId, actor.spaceId), isNotNull(effectiveRole(actor.userId, rooms)))
      : undefined;
  // Inaccessible rooms are left out only here, so that they take as long as the others.
  const rows = await db
    .select({ id: rooms.id, isAccessible: sql<boolean>`${isAccessible ?? sql`true`}` })
    .from(rooms)
    // One parameter, however many rooms there are.
    .where(sql`${rooms.id} = any(${sql.param(roomIds)}::uuid[])`);
  return rows.filter((row) => row.isAccessible).map((row) => row.id);
}
