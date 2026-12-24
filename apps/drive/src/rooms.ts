import {
  type Actor,
  authorize,
  CoreError,
  type Database,
  type Db,
  hasPgCode,
  type Role,
  type RoomAccess,
  usersWithAccess,
} from '@roomtree/core';
import { HttpError } from '@roomtree/service-kit';
import { eq, sql } from 'drizzle-orm';
import pLimit, { type LimitFunction } from 'p-limit';
import { deletedRooms } from './schema.js';

/** A transaction, as opposed to a database, where every statement stands alone. */
export type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * How many of the 10 connections of a replica one room can take. Uploads that are being finished do
 * not need the lock of the room, so they do not queue behind the changes that wait for it.
 */
const CONNECTIONS = { change: 4, upload: 2 };
/** How long a change waits for the others in its room. */
const WAIT_MS = 5_000;
const LOCK_TIMEOUT = '55P03';

const busyRooms = new Map<string, { limit: LimitFunction; changes: number }>();

/**
 * Runs a transaction that may have to wait for others in the same room. Only a few of them have a
 * connection meanwhile, so that a large deletion in one room does not stop the other rooms. One
 * that waits too long fails with `service_unavailable`.
 */
export async function inRoom<T>(
  db: Database,
  roomId: string,
  change: (tx: Transaction) => Promise<T>,
  kind: keyof typeof CONNECTIONS = 'change',
): Promise<T> {
  const key = `${kind} ${roomId.toLowerCase()}`;
  const room = busyRooms.get(key) ?? { limit: pLimit(CONNECTIONS[kind]), changes: 0 };
  busyRooms.set(key, room);
  room.changes += 1;
  const deadline = performance.now() + WAIT_MS;
  try {
    return await room.limit(async () => {
      const left = Math.ceil(deadline - performance.now());
      if (left <= 0) throw busy(new Error('Too many changes are waiting for the room'));
      return db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('lock_timeout', ${String(left)}, true)`);
        return change(tx);
      });
    });
  } catch (error) {
    throw hasPgCode(error, LOCK_TIMEOUT) ? busy(error) : error;
  } finally {
    room.changes -= 1;
    if (!room.changes) busyRooms.delete(key);
  }
}

const busy = (cause: unknown) => new HttpError('service_unavailable', { cause });

/**
 * Locks a room until the transaction ends. Changes to its folders, and its cleanup, need `update`
 * and run one after another. Adding or moving a file needs only `share`: many can run at once, but
 * no folder disappears meanwhile.
 *
 * Take it before every other lock. A transaction that has it as `share` must not ask for `update`,
 * because two of them would wait for each other.
 */
export async function lockRoom(
  tx: Transaction,
  roomId: string,
  mode: 'share' | 'update',
): Promise<void> {
  // Not the lock of a row: PostgreSQL lets new share locks on a row pass a waiting `update`, which
  // could then wait forever while many files are added. Advisory locks are given out in order.
  // Rooms that happen to have the same hash only wait for each other. The cast makes one text of
  // all ways to write an ID.
  const lock = mode === 'share' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await tx.execute(sql`select ${lock}(hashtextextended(${roomId}::uuid::text, 0))`);
}

/** Locks a room as `lockRoom` does. Throws when it has been deleted. */
export async function lockExistingRoom(
  tx: Transaction,
  roomId: string,
  mode: 'share' | 'update',
): Promise<void> {
  await lockRoom(tx, roomId, mode);
  // A new statement, so it sees what was committed while this one was waiting.
  const [deleted] = await tx.select().from(deletedRooms).where(eq(deletedRooms.roomId, roomId));
  if (deleted) throw new CoreError('room_not_found');
}

/**
 * Checks access once more, after a request has waited. Unlike at the start of a request, this also
 * has to notice a person who was disabled or deleted in the meantime.
 */
export async function authorizeAgain(
  core: Db,
  actor: Actor,
  roomId: string,
  minimum: Role,
): Promise<RoomAccess> {
  if (actor.kind === 'user' && !(await usersWithAccess(core, roomId, [actor.userId])).length) {
    throw new CoreError('room_not_found');
  }
  return authorize(core, actor, roomId, minimum);
}

/**
 * For a caller who asked for a file or folder: a room that is missing or hidden must not be
 * mentioned.
 */
export function hideRoom(error: unknown, code: 'file_not_found' | 'folder_not_found'): unknown {
  return error instanceof CoreError && error.code === 'room_not_found'
    ? new HttpError(code)
    : error;
}
