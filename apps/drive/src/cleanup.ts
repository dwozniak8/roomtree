import type { CoreEvent, Database } from '@roomtree/core';
import { and, asc, eq, inArray, lte, notExists, sql } from 'drizzle-orm';
import { removeFiles } from './removal.js';
import { files, now, objects, roomState } from './schema.js';
import type { Storage } from './storage.js';

/** How many objects are deleted from the storage at once. */
const BATCH = 20;

/**
 * Removes the files of a deleted room. Repeating it changes nothing, and it does not need the
 * storage. The files of a deleted user stay with their rooms.
 */
export async function handleCoreEvent(event: CoreEvent, db: Database): Promise<void> {
  if (event.type !== 'room.deleted') return;
  const { roomId } = event.payload;
  await db.transaction(async (tx) => {
    // The row stays, also for a room without files: it stops a file that is on its way.
    await tx
      .insert(roomState)
      .values({ roomId, deletedAt: now })
      .onConflictDoUpdate({ target: roomState.roomId, set: { deletedAt: now } });
    await removeFiles(tx, eq(files.roomId, roomId));
  });
}

/** Deletes files that never got their content, and every object whose time has come. */
export async function cleanUp(db: Database, storage: Storage, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && (await removeWaitingFile(db))) {
    // Another one may be waiting.
  }
  while (!signal.aborted && (await deleteObjects(db, storage))) {
    // Another batch may be waiting.
  }
}

/** One file at a time, so that replicas never wait for each other in a circle. */
async function removeWaitingFile(db: Database): Promise<boolean> {
  const removed = await removeFiles(
    db,
    sql`id = (
      select id from ${files}
      where uploaded_at is null and created_at < ${now} - interval '24 hours'
      order by created_at limit 1 for update skip locked
    )`,
  );
  return removed > 0;
}

/** Returns whether there may be more. Rows of objects that could not be deleted stay. */
async function deleteObjects(db: Database, storage: Storage): Promise<boolean> {
  const { count, failure } = await db.transaction(async (tx) => {
    const batch = await tx
      .select({ id: objects.id })
      .from(objects)
      .where(
        and(
          lte(objects.deleteAfter, now),
          // Cannot happen, but a mistake here would destroy someone's file.
          notExists(tx.select({ id: files.id }).from(files).where(eq(files.objectId, objects.id))),
        ),
      )
      .orderBy(asc(objects.deleteAfter))
      .limit(BATCH)
      .for('update', { skipLocked: true });
    const results = await Promise.allSettled(batch.map(({ id }) => storage.delete(id)));
    const deleted = batch.filter((_, index) => results[index]?.status === 'fulfilled');
    if (deleted.length) {
      await tx.delete(objects).where(
        inArray(
          objects.id,
          deleted.map(({ id }) => id),
        ),
      );
    }
    return {
      count: batch.length,
      failure: results.find((result) => result.status === 'rejected'),
    };
  });
  if (failure) throw failure.reason;
  return count === BATCH;
}

/** Leaves an object that no file uses to the next cleanup. */
export async function discardObject(db: Database, id: string): Promise<void> {
  // An object without `delete_after` belongs to a file.
  await db
    .update(objects)
    .set({ deleteAfter: now })
    .where(and(eq(objects.id, id), sql`${objects.deleteAfter} is not null`));
}
