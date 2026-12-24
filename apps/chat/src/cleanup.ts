import type { CoreEvent, Database } from '@roomtree/core';
import { eq } from 'drizzle-orm';
import { publish } from './live/notices.js';
import { lockRoom, takeNumber } from './numbers.js';
import { mentions, messages, now, roomState, roomUsers } from './schema.js';

/** Removes what belonged to a deleted room or user. Repeating it changes nothing. */
export async function handleCoreEvent(event: CoreEvent, db: Database): Promise<void> {
  if (event.type === 'room.deleted') await forgetRoom(db, event.payload);
  if (event.type === 'user.deleted') await forgetUser(db, event.payload.userId);
}

async function forgetRoom(
  db: Database,
  { roomId, spaceId }: { roomId: string; spaceId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    // The row stays, also for a room without messages: it stops a write that is on its way.
    await tx
      .insert(roomState)
      .values({ roomId, deletedAt: now })
      .onConflictDoUpdate({ target: roomState.roomId, set: { deletedAt: now } });
    await tx.delete(messages).where(eq(messages.roomId, roomId));
    await tx.delete(roomUsers).where(eq(roomUsers.roomId, roomId));
    await publish(tx, { type: 'room.deleted', roomId });
  });
  const parents = await db
    .select({ id: messages.id, roomId: messages.roomId })
    .from(messages)
    .where(eq(messages.threadId, roomId));
  for (const parent of parents) await detachThread(db, { ...parent, spaceId });
}

/** A thread and the message above it are in the same space. */
async function detachThread(
  db: Database,
  message: { id: string; roomId: string; spaceId: string },
): Promise<void> {
  await db.transaction(async (tx) => {
    const last = await lockRoom(tx, message.roomId);
    const changeNumber = await takeNumber(tx, message, last);
    await tx
      .update(messages)
      .set({ threadId: null, changeNumber })
      .where(eq(messages.id, message.id));
  });
}

/** The person's messages stay. */
async function forgetUser(db: Database, userId: string): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.delete(mentions).where(eq(mentions.userId, userId));
    await tx.delete(roomUsers).where(eq(roomUsers.userId, userId));
    await publish(tx, { type: 'user.deleted', userId });
  });
}
