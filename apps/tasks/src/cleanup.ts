import type { CoreEvent, Database } from '@roomtree/core';
import { eq } from 'drizzle-orm';
import { lock } from './locks.js';
import { now, tasks } from './schema.js';

/** Removes what belonged to a deleted room or person. Repeating it changes nothing. */
export async function handleCoreEvent(event: CoreEvent, db: Database): Promise<void> {
  if (event.type === 'room.deleted') await forgetRoom(db, event.payload.roomId);
  if (event.type === 'user.deleted') await forgetPerson(db, event.payload.userId);
}

async function forgetRoom(db: Database, roomId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx, 'room', roomId, 'update');
    await tx.delete(tasks).where(eq(tasks.roomId, roomId));
  });
}

/** Their tasks stay, but nobody waits for them any more. */
async function forgetPerson(db: Database, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lock(tx, 'person', userId, 'update');
    await tx
      .update(tasks)
      .set({ assigneeId: null, updatedAt: now })
      .where(eq(tasks.assigneeId, userId));
  });
}
