import { eq, type SQL, sql } from 'drizzle-orm';
import { type AnyPgColumn, alias } from 'drizzle-orm/pg-core';
import { validate as isUuid } from 'uuid';
import type { Db } from './db.js';
import { CoreError } from './errors.js';
import { rooms } from './schema.js';

export type Role = 'viewer' | 'member' | 'admin';

/** Who performs an operation. A user is always limited to the space of their token. */
export type Actor = { kind: 'server' } | { kind: 'user'; userId: string; spaceId: string };

const RANK: Record<Role, number> = { viewer: 1, member: 2, admin: 3 };

export interface RoomAccess {
  id: string;
  parentId: string | null;
  spaceId: string;
  accessRootId: string;
  path: string[];
  type: 'space' | 'room' | 'thread';
  isPrivate: boolean;
  /** Null only for the server, which needs no role. */
  role: Role | null;
}

/** The user's highest role in a room, including inherited ones, or null without access. */
export function effectiveRole(
  userId: string | AnyPgColumn | null,
  room: { path: AnyPgColumn; accessRootId: AnyPgColumn },
): SQL<Role | null> {
  return sql<Role | null>`effective_role(${userId}, ${room.path}, ${room.accessRootId})`;
}

/**
 * Loads a room and checks the actor's role in it. A room that is missing, in another
 * space or not accessible always gives `room_not_found`, so its existence never leaks.
 */
export async function authorize(
  db: Db,
  actor: Actor,
  roomId: string,
  minimum: Role,
): Promise<RoomAccess> {
  if (!isUuid(roomId)) throw new CoreError('room_not_found');
  const userId = actor.kind === 'user' ? actor.userId : null;
  const [room] = await db
    .select({
      id: rooms.id,
      parentId: rooms.parentId,
      spaceId: rooms.spaceId,
      accessRootId: rooms.accessRootId,
      path: rooms.path,
      type: rooms.type,
      isPrivate: rooms.isPrivate,
      role: effectiveRole(userId, rooms),
    })
    .from(rooms)
    .where(eq(rooms.id, roomId));
  if (!room) throw new CoreError('room_not_found');
  if (actor.kind === 'server') return room;
  if (room.spaceId !== actor.spaceId || !room.role) throw new CoreError('room_not_found');
  if (RANK[room.role] < RANK[minimum]) throw new CoreError('insufficient_role');
  return room;
}

/**
 * Structural changes lock the space row. Creating a room takes a shared lock; updating
 * and deleting take an exclusive one, so a branch cannot grow while it changes.
 */
export async function lockSpaceOf(tx: Db, roomId: string, mode: 'share' | 'update'): Promise<void> {
  if (!isUuid(roomId)) throw new CoreError('room_not_found');
  const target = alias(rooms, 'target');
  const spaceId = tx.select({ id: target.spaceId }).from(target).where(eq(target.id, roomId));
  const locked = await tx
    .select({ id: rooms.id })
    .from(rooms)
    .where(eq(rooms.id, spaceId))
    .for(mode);
  if (!locked.length) throw new CoreError('room_not_found');
}
