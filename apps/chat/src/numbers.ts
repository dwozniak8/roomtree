import { CoreError, type Db } from '@roomtree/core';
import { eq } from 'drizzle-orm';
import { publish } from './live/notices.js';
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

/**
 * Uses the number after `last` for a change of a message, and tells the replicas about it. The room
 * must be locked.
 */
export async function takeNumber(
  tx: Db,
  { id, roomId, spaceId }: { id: string; roomId: string; spaceId: string },
  last: number,
): Promise<number> {
  const number = last + 1;
  await tx.update(roomState).set({ lastNumber: number }).where(eq(roomState.roomId, roomId));
  await publish(tx, { type: 'change', roomId, spaceId, messageId: id, number });
  return number;
}

/** The number of the latest change in a room. */
export async function lastNumberOf(db: Db, roomId: string): Promise<number> {
  const [state] = await db
    .select({ lastNumber: roomState.lastNumber })
    .from(roomState)
    .where(eq(roomState.roomId, roomId));
  return state?.lastNumber ?? 0;
}
