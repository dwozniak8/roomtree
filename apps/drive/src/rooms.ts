import { CoreError, type Db } from '@roomtree/core';
import { HttpError } from '@roomtree/service-kit';
import { eq, sql } from 'drizzle-orm';
import { roomState } from './schema.js';

/**
 * Locks the row of a room until the transaction ends, which also keeps the room from being cleaned
 * up. Changes to its folders need `update` and run one after another. Adding or moving a file needs
 * only `share`: many can run at once, but no folder disappears meanwhile.
 *
 * Take it before every other lock. A transaction that has it as `share` must not ask for `update`,
 * because two of them would wait for each other.
 */
export async function lockRoom(tx: Db, roomId: string, mode: 'share' | 'update'): Promise<void> {
  // PostgreSQL lets new share locks on a row pass a waiting `update`, which could then wait forever
  // while many files are added. Advisory locks are given out in order. Rooms that happen to have the
  // same hash only wait for each other.
  const lock = mode === 'share' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  await tx.execute(sql`select ${lock}(hashtextextended(${roomId}, 0))`);
  await tx.insert(roomState).values({ roomId }).onConflictDoNothing();
  const [state] = await tx
    .select({ deletedAt: roomState.deletedAt })
    .from(roomState)
    .where(eq(roomState.roomId, roomId))
    .for(mode);
  if (!state || state.deletedAt) throw new CoreError('room_not_found');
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
