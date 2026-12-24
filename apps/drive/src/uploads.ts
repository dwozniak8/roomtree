import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Actor } from '@roomtree/core';
import { HttpError, hideRoom } from '@roomtree/service-kit';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { discardObject } from './cleanup.js';
import { authorizeUploader, type Drive, type File } from './files.js';
import { authorizeAgain, inRoom, type Transaction } from './rooms.js';
import { files, now, objects } from './schema.js';
import { receive } from './transfer.js';

/** Longer than the longest upload, so the cleanup never deletes an object that is being written. */
const PROTECTION = sql`${now} + interval '2 hours'`;

/** Stores the content of an announced file. */
export async function uploadContent(
  drive: Drive,
  actor: Actor,
  id: string,
  request: IncomingMessage,
  options: { idleMs?: number | undefined },
): Promise<File> {
  const { db, storage } = drive;
  const file = await authorizeUploader(drive, actor, id);
  if (file.uploadedAt) throw new HttpError('file_already_uploaded');
  const announced = request.headers['content-length'];
  if (announced !== undefined && Number(announced) !== file.size) {
    throw new HttpError('size_mismatch');
  }

  const objectId = randomUUID();
  // Before the first byte: whatever happens now, the cleanup knows about the object.
  await db.insert(objects).values({ id: objectId, deleteAfter: PROTECTION as never });
  // If this fails, the row keeps its two hours, because the storage may still be busy with it.
  const sha256 = await receive(
    request,
    file.size,
    (body, signal) => storage.put(objectId, file.size, body, signal),
    options,
  );
  try {
    if (file.sha256 !== null && file.sha256 !== sha256) throw new HttpError('checksum_mismatch');
    return await finish(drive, actor, file, objectId, sha256);
  } catch (error) {
    // Only speeds up the cleanup, so a failure here must not hide the first one.
    await discardObject(db, objectId).catch(() => {});
    throw error;
  }
}

/** Connects the object to its file. From then on, others see the file. */
async function finish(
  { core, db }: Drive,
  actor: Actor,
  { id, roomId }: File,
  objectId: string,
  sha256: string,
): Promise<File> {
  const connect = async (tx: Transaction) => {
    const [current] = await tx
      .select({ uploadedAt: files.uploadedAt })
      .from(files)
      .where(eq(files.id, id))
      .for('update');
    if (!current) throw new HttpError('file_not_found');
    // The person may have lost access during the upload.
    await authorizeAgain(core, actor, roomId, 'member').catch((error) => {
      throw hideRoom(error, 'file_not_found');
    });
    if (current.uploadedAt) throw new HttpError('file_already_uploaded');
    const { rowCount } = await tx
      .update(objects)
      .set({ deleteAfter: null })
      .where(and(eq(objects.id, objectId), isNotNull(objects.deleteAfter)));
    if (!rowCount) {
      const cause = new Error('The cleanup deleted the object before the upload was finished');
      throw new HttpError('service_unavailable', { cause });
    }
    const [file] = await tx
      .update(files)
      .set({ objectId, sha256, uploadedAt: now as never, updatedAt: now as never })
      .where(eq(files.id, id))
      .returning();
    return file as File;
  };
  return inRoom(db, roomId, connect, 'upload');
}
