import { CoreError, type Db } from '@roomtree/core';
import { eq } from 'drizzle-orm';
import { roomState } from './schema.js';

/**
 * Locks the counter of a room until the transaction ends, so that its numbers have no gaps and
 * follow commit order. Take this lock before any other row of the room.
 */
export async function lockRoom(tx: Db, roomId: string): Promise<number> {
  await tx.insert(roomState).values({ roomId }).onConflictDoNothing();
  const [state] = await tx
    .select({ lastNumber: roomState.lastNumber, deletedAt: roomState.deletedAt })
    .from(roomState)
    .where(eq(roomState.roomId, roomId))
    .for('update');
  if (!state || state.deletedAt) throw new CoreError('room_not_found');
  return state.lastNumber;
}

/** Uses the number after `last`. The room must be locked. */
export async function takeNumber(tx: Db, roomId: string, last: number): Promise<number> {
  const lastNumber = last + 1;
  await tx.update(roomState).set({ lastNumber }).where(eq(roomState.roomId, roomId));
  return lastNumber;
}
