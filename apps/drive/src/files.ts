import {
  type Actor,
  accessibleRooms,
  assertMetadataSize,
  authorize,
  CoreError,
  type Database,
  type Db,
  type Page,
  type Role,
  usersWithAccess,
} from '@roomtree/core';
import { HttpError } from '@roomtree/service-kit';
import { and, desc, eq, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import type { Connected } from './connect.js';
import { assertFolder, inFolder, type Place } from './folders.js';
import type { LinkClaims } from './links.js';
import { removeFiles } from './removal.js';
import { authorizeAgain, hideRoom, inRoom, lockExistingRoom, type Transaction } from './rooms.js';
import { files, now, spaceUsage } from './schema.js';

export interface Drive extends Connected {
  core: Database;
  db: Database;
}

type Metadata = Record<string, unknown>;

export interface FileInput extends Place {
  name: string;
  size: number;
  contentType: string;
  sha256?: string | undefined;
  metadata?: Metadata | undefined;
}

export interface FilePatch {
  name?: string | undefined;
  /** Null moves the file to the top of the room. */
  folderId?: string | null | undefined;
  metadata?: Metadata | undefined;
}

export type File = typeof files.$inferSelect;

const notFound = () => new HttpError('file_not_found');

export async function findFile(db: Db, id: string): Promise<File | undefined> {
  if (!isUuid(id)) return undefined;
  const [file] = await db.select().from(files).where(eq(files.id, id));
  return file;
}

/** Until its content arrives, a file is visible only to its uploader and the server. */
const isVisible = (file: File, actor: Actor) =>
  file.uploadedAt !== null || actor.kind === 'server' || file.uploaderId === actor.userId;

/** Loads a file and the actor's role in its room. No access looks like no file. */
async function authorizeFile({ core, db }: { core: Db; db: Db }, actor: Actor, id: string) {
  const file = await findFile(db, id);
  if (!file || !isVisible(file, actor)) throw notFound();
  try {
    const { role } = await authorize(core, actor, file.roomId, 'viewer');
    return { file, role };
  } catch (error) {
    throw hideRoom(error, 'file_not_found');
  }
}

/** Loads a file for its uploader, if they are still a member, or for the server. */
export async function authorizeUploader(drive: Drive, actor: Actor, id: string): Promise<File> {
  const { file, role } = await authorizeFile(drive, actor, id);
  assertUploader(file, actor, role);
  return file;
}

function assertUploader(file: File, actor: Actor, role: Role | null): void {
  if (actor.kind === 'server') return;
  if (file.uploaderId !== actor.userId) throw new HttpError('not_file_uploader');
  if (role === 'viewer') throw new CoreError('insufficient_role');
}

/** Loads a file for whoever may change or delete it. */
async function authorizeChange(
  drive: { core: Db; db: Db },
  actor: Actor,
  id: string,
): Promise<File> {
  const { file, role } = await authorizeFile(drive, actor, id);
  if (role !== 'admin') assertUploader(file, actor, role);
  return file;
}

/**
 * Locks the row of a file and then checks again whether the actor may change or delete it. While
 * the request was waiting, the person may have been removed, or an admin may have become a member.
 */
async function lockForChange(
  core: Database,
  tx: Transaction,
  actor: Actor,
  { id, roomId }: File,
): Promise<void> {
  await tx.select({ id: files.id }).from(files).where(eq(files.id, id)).for('update');
  await authorizeAgain(core, actor, roomId, 'member').catch((error) => {
    throw hideRoom(error, 'file_not_found');
  });
  await authorizeChange({ core, db: tx }, actor, id);
}

async function reserve(tx: Db, spaceId: string, size: number, limit: number | null) {
  const usedBytes = sql`${spaceUsage.usedBytes} + ${size}`;
  if (limit !== null && size > limit) throw new HttpError('space_full');
  const { rowCount } = await tx
    .insert(spaceUsage)
    .values({ spaceId, usedBytes: size })
    .onConflictDoUpdate({
      target: spaceUsage.spaceId,
      set: { usedBytes },
      ...(limit !== null && { setWhere: lte(usedBytes, limit) }),
    });
  if (!rowCount) throw new HttpError('space_full');
}

/** Announces a file and reserves its size. */
export async function createFile(
  drive: Drive,
  actor: Actor,
  roomId: string,
  input: FileInput,
): Promise<File> {
  const { core, maxFileBytes, maxSpaceBytes } = drive;
  if (input.metadata) assertMetadataSize(input.metadata);
  const { spaceId } = await authorize(core, actor, roomId, 'member');
  if (input.size > maxFileBytes) {
    throw new HttpError('file_too_large', {
      errors: [{ field: 'size', message: `At most ${maxFileBytes} bytes` }],
    });
  }
  const { name, size, contentType, sha256, metadata = {} } = input;
  const uploaderId = actor.kind === 'user' ? actor.userId : null;
  return inFolder(drive, actor, roomId, input, async (tx, folderId) => {
    await reserve(tx, spaceId, size, maxSpaceBytes);
    const [file] = await tx
      .insert(files)
      .values({
        id: uuidv7(),
        roomId,
        spaceId,
        folderId,
        uploaderId,
        name,
        size,
        contentType,
        sha256,
        metadata,
      })
      .returning();
    return file as File;
  });
}

export async function getFile(drive: Drive, actor: Actor, id: string): Promise<File> {
  return (await authorizeFile(drive, actor, id)).file;
}

/** Those of the files that exist and are visible, in the order of `ids`. */
export async function getFiles(drive: Drive, actor: Actor, ids: string[]): Promise<File[]> {
  const { core, db } = drive;
  const rows = await db
    .select()
    .from(files)
    .where(
      inArray(
        files.id,
        ids.filter((id) => isUuid(id)),
      ),
    );
  const visible = rows.filter((file) => isVisible(file, actor));
  const roomIds = [...new Set(visible.map((file) => file.roomId))];
  const readable = new Set(
    actor.kind === 'user'
      ? await accessibleRooms(core, actor, roomIds)
      : // The server sees every room that core has not deleted.
        await existingRooms(core, actor, roomIds),
  );
  const found = new Map(
    visible.filter((file) => readable.has(file.roomId)).map((file) => [file.id, file]),
  );
  return [...new Set(ids)].flatMap((id) => found.get(id.toLowerCase()) ?? []);
}

async function existingRooms(core: Database, actor: Actor, roomIds: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const roomId of roomIds) {
    try {
      found.push((await authorize(core, actor, roomId, 'viewer')).id);
    } catch (error) {
      if (!(error instanceof CoreError)) throw error;
    }
  }
  return found;
}

/** The uploaded files of a room or of one folder, newest first. */
export async function listFiles(
  { core, db }: Drive,
  actor: Actor,
  roomId: string,
  query: {
    limit: number;
    cursor?: string | undefined;
    /** Null is the top of the room. */
    folderId?: string | null | undefined;
  },
): Promise<Page<File>> {
  const { limit, cursor, folderId } = query;
  await authorize(core, actor, roomId, 'viewer');
  if (folderId) await assertFolder(db, roomId, folderId);
  // The IDs are ordered by the time at which the files were announced.
  const rows = await db
    .select()
    .from(files)
    .where(
      and(
        eq(files.roomId, roomId),
        folderId === null ? isNull(files.folderId) : undefined,
        folderId ? eq(files.folderId, folderId) : undefined,
        isNotNull(files.uploadedAt),
        cursor === undefined ? undefined : lt(files.id, cursor),
      ),
    )
    .orderBy(desc(files.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}

export async function updateFile(
  drive: Drive,
  actor: Actor,
  id: string,
  { name, metadata, folderId }: FilePatch,
): Promise<File> {
  if (metadata) assertMetadataSize(metadata);
  const before = await authorizeChange(drive, actor, id);
  const { roomId } = before;
  const file = await inRoom(drive.db, roomId, async (tx) => {
    if (folderId !== undefined) {
      await lockExistingRoom(tx, roomId, 'share').catch((error) => {
        throw hideRoom(error, 'file_not_found');
      });
    }
    await lockForChange(drive.core, tx, actor, before);
    if (folderId) await assertFolder(tx, roomId, folderId);
    const [updated] = await tx
      .update(files)
      .set({ name, metadata, folderId, updatedAt: now as never })
      .where(eq(files.id, id))
      .returning();
    return updated;
  });
  if (!file) throw notFound();
  return file;
}

/** Deletes a file for good. */
export async function deleteFile(drive: Drive, actor: Actor, id: string): Promise<void> {
  const file = await authorizeChange(drive, actor, id);
  await inRoom(drive.db, file.roomId, async (tx) => {
    await lockForChange(drive.core, tx, actor, file);
    await removeFiles(tx, eq(files.id, id));
  });
}

export async function getUsage({ core, db, maxSpaceBytes }: Drive, actor: Actor, spaceId: string) {
  const { type } = await authorize(core, actor, spaceId, 'viewer');
  if (type !== 'space') throw new CoreError('room_not_found');
  const [usage] = await db
    .select({ usedBytes: spaceUsage.usedBytes })
    .from(spaceUsage)
    .where(eq(spaceUsage.spaceId, spaceId));
  return { usedBytes: usage?.usedBytes ?? 0, maxBytes: maxSpaceBytes };
}

/** The file that a valid link leads to, if the person it was created for still has access. */
export async function getLinkedFile(
  { core, db }: Drive,
  { fileId, userId }: LinkClaims,
): Promise<File & { objectId: string; sha256: string }> {
  const file = await findFile(db, fileId);
  if (!file?.objectId || !file.sha256) throw notFound();
  const { objectId, sha256 } = file;
  if (userId === null) {
    await authorize(core, { kind: 'server' }, file.roomId, 'viewer').catch((error) => {
      throw hideRoom(error, 'file_not_found');
    });
  } else if (!(await usersWithAccess(core, file.roomId, [userId])).length) {
    throw notFound();
  }
  return { ...file, objectId, sha256 };
}
