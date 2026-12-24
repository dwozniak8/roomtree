import type { CoreEvent, Database } from '@roomtree/core';
import { and, asc, eq, inArray, lte, notExists, type SQL, sql } from 'drizzle-orm';
import { removeFiles } from './removal.js';
import { lockRoom } from './rooms.js';
import { deletedRooms, files, folders, now, objects } from './schema.js';
import type { Storage } from './storage.js';

/** How many objects are deleted from the storage at once. */
const BATCH = 20;
/** When an object that could not be deleted is tried again. */
const RETRY = sql`${now} + interval '1 minute'`;

/**
 * Removes the files and folders of a deleted room. Repeating it changes nothing, and it does not need the
 * storage. The files of a deleted user stay with their rooms.
 */
export async function handleCoreEvent(event: CoreEvent, db: Database): Promise<void> {
  if (event.type !== 'room.deleted') return;
  const { roomId } = event.payload;
  await db.transaction(async (tx) => {
    // Waits for the files that are being added now, and stops all later ones.
    await lockRoom(tx, roomId, 'update');
    await tx.insert(deletedRooms).values({ roomId }).onConflictDoNothing();
    await removeFiles(tx, eq(files.roomId, roomId));
    await tx.delete(folders).where(eq(folders.roomId, roomId));
  });
}

/** Deletes files that never got their content, and every object whose time has come. */
export async function cleanUp(db: Database, storage: Storage, signal: AbortSignal): Promise<void> {
  while (!signal.aborted && (await removeWaitingFile(db))) {
    // Another one may be waiting.
  }
  await deleteObjects(db, storage, signal);
}

/** One file at a time, so that replicas never wait for each other in a circle. */
async function removeWaitingFile(db: Database): Promise<boolean> {
  const removed = await db.transaction((tx) =>
    removeFiles(
      tx,
      sql`id = (
        select id from ${files}
        where uploaded_at is null and created_at < ${now} - interval '24 hours'
        order by created_at limit 1 for update skip locked
      )`,
    ),
  );
  return removed > 0;
}

/**
 * Deletes every object that is due now. One that the storage does not delete is put off, so that it
 * cannot hold up the others. The first such failure is thrown at the end. A batch in which every
 * deletion fails ends the pass, because the storage is probably down.
 */
async function deleteObjects(db: Database, storage: Storage, signal: AbortSignal): Promise<void> {
  // As text, because a Date would lose the microseconds. Without this limit, a pass that takes long
  // would meet the objects it has put off again, and might never end.
  const { rows } = await db.execute<{ start: string }>(sql`select ${now}::text as start`);
  const due = sql`${rows[0]?.start}::timestamptz`;
  let failure: { reason: unknown } | undefined;
  while (!signal.aborted) {
    const { count, kept, failed } = await deleteBatch(db, storage, due);
    failure ??= failed;
    if (count < BATCH || kept === count) break;
  }
  if (failure) throw failure.reason;
}

async function deleteBatch(db: Database, storage: Storage, due: SQL) {
  return db.transaction(async (tx) => {
    const batch = await tx
      .select({ id: objects.id })
      .from(objects)
      .where(
        and(
          lte(objects.deleteAfter, due),
          // Cannot happen, but a mistake here would destroy someone's file.
          notExists(tx.select({ id: files.id }).from(files).where(eq(files.objectId, objects.id))),
        ),
      )
      .orderBy(asc(objects.deleteAfter))
      .limit(BATCH)
      .for('update', { skipLocked: true });
    const results = await Promise.allSettled(batch.map(({ id }) => storage.delete(id)));
    const idsOf = (status: 'fulfilled' | 'rejected') =>
      batch.filter((_, index) => results[index]?.status === status).map(({ id }) => id);
    const deleted = idsOf('fulfilled');
    const kept = idsOf('rejected');
    if (deleted.length) await tx.delete(objects).where(inArray(objects.id, deleted));
    if (kept.length) {
      // The rows are still locked, so none of them has been given to a file in the meantime.
      await tx.update(objects).set({ deleteAfter: RETRY }).where(inArray(objects.id, kept));
    }
    return {
      count: batch.length,
      kept: kept.length,
      failed: results.find((result) => result.status === 'rejected'),
    };
  });
}

/** Leaves an object that no file uses to the next cleanup. */
export async function discardObject(db: Database, id: string): Promise<void> {
  // An object without `delete_after` belongs to a file.
  await db
    .update(objects)
    .set({ deleteAfter: now })
    .where(and(eq(objects.id, id), sql`${objects.deleteAfter} is not null`));
}
