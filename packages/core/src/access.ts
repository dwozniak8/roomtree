import { validate as isUuid } from 'uuid';
import type { Db } from './db.js';
import { CoreError } from './errors.js';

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
  const { rows } = await db.query<RoomAccess>(
    `select id, parent_id as "parentId", space_id as "spaceId",
       access_root_id as "accessRootId", path, type, is_private as "isPrivate",
       effective_role($2, path, access_root_id) as role
     from rooms where id = $1`,
    [roomId, userId],
  );
  const room = rows[0];
  if (!room) throw new CoreError('room_not_found');
  if (actor.kind === 'server') return room;
  if (room.spaceId !== actor.spaceId || !room.role) throw new CoreError('room_not_found');
  if (RANK[room.role] < RANK[minimum]) throw new CoreError('insufficient_role');
  return room;
}

/**
 * Structural changes lock the space row. Creating a room takes a shared lock; changing
 * privacy and deleting take an exclusive one, so a branch cannot grow while it changes.
 */
export async function lockSpaceOf(tx: Db, roomId: string, mode: 'share' | 'update'): Promise<void> {
  if (!isUuid(roomId)) throw new CoreError('room_not_found');
  const { rowCount } = await tx.query(
    `select id from rooms where id = (select space_id from rooms where id = $1) for ${mode}`,
    [roomId],
  );
  if (!rowCount) throw new CoreError('room_not_found');
}
