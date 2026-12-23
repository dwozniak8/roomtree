import {
  type Actor,
  authorize,
  CoreError,
  type Database,
  type Db,
  type Page,
  type Role,
} from '@roomtree/core';
import { HttpError } from '@roomtree/service-kit';
import { and, asc, eq, gt, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import { removeFiles } from './removal.js';
import { hideRoom, lockRoom } from './rooms.js';
import { files, folders, now } from './schema.js';

/** A folder at the top of the room is on level 1. */
export const MAX_DEPTH = 32;

interface Databases {
  core: Database;
  db: Database;
}

export type Folder = typeof folders.$inferSelect;

/** Where a file goes. Null is the top of the room. */
export interface Place {
  folderId?: string | null | undefined;
  /** Names of folders below `folderId`. Missing ones are created. */
  folderPath?: string[] | undefined;
}

const notFound = () => new HttpError('folder_not_found');

/** Loads a folder and the actor's role in its room. No access looks like no folder. */
async function authorizeFolder({ core, db }: Databases, actor: Actor, id: string) {
  if (!isUuid(id)) throw notFound();
  const [folder] = await db.select().from(folders).where(eq(folders.id, id));
  if (!folder) throw notFound();
  try {
    const { role } = await authorize(core, actor, folder.roomId, 'viewer');
    return { folder, role };
  } catch (error) {
    throw hideRoom(error, 'folder_not_found');
  }
}

const isManager = (actor: Actor, role: Role | null) => actor.kind === 'server' || role === 'admin';

export async function assertFolder(db: Db, roomId: string, id: string): Promise<void> {
  const [folder] = await db
    .select({ id: folders.id })
    .from(folders)
    .where(and(eq(folders.id, id), eq(folders.roomId, roomId)));
  if (!folder) throw notFound();
}

const isIn = (roomId: string, parentId: string | null) =>
  and(
    eq(folders.roomId, roomId),
    parentId === null ? isNull(folders.parentId) : eq(folders.parentId, parentId),
  );

/** The folder and those it is in, up to the top of the room. */
async function idsAbove(tx: Db, id: string): Promise<string[]> {
  const { rows } = await tx.execute<{ id: string }>(sql`
    with recursive above as (
      select id, parent_id from ${folders} where id = ${id}
      union all
      select f.id, f.parent_id from ${folders} f join above on f.id = above.parent_id
    )
    select id from above`);
  return rows.map((row) => row.id);
}

/** A subquery of the folder and everything below it, as `id` and `level`, which starts at 1. */
const below = (id: string): SQL => sql`
  with recursive below as (
    select id, 1 as level from ${folders} where id = ${id}
    union all
    select f.id, level + 1 from ${folders} f join below on f.parent_id = below.id
  )`;

/** Throws when folders with this many levels do not fit below `parentId`. */
async function assertDepth(tx: Db, parentId: string | null, levels: number): Promise<void> {
  const above = parentId === null ? 0 : (await idsAbove(tx, parentId)).length;
  if (above + levels > MAX_DEPTH) throw new HttpError('invalid_folder_move');
}

/** The deepest existing folder of a path below `parentId`, and how many of the names lead to it. */
async function follow(tx: Db, roomId: string, parentId: string | null, path: string[]) {
  const { rows } = await tx.execute<{ id: string; level: number }>(sql`
    with recursive found as (
      select id, 1 as level from ${folders}
      where ${isIn(roomId, parentId)} and name = ${path[0]}
      union all
      select f.id, level + 1 from ${folders} f
      join found on f.parent_id = found.id and f.room_id = ${roomId}
        and f.name = (${sql.param(path)}::text[])[level + 1]
    )
    select id, level from found order by level desc limit 1`);
  return { folderId: rows[0]?.id ?? parentId, found: rows[0]?.level ?? 0 };
}

/**
 * Runs `use` with the folder that `place` leads to, in a transaction in which the folder cannot
 * disappear. If folders have to be created, that happens in the same transaction.
 */
export async function inFolder<T>(
  db: Database,
  actor: Actor,
  roomId: string,
  { folderId: start = null, folderPath: path = [] }: Place,
  use: (tx: Db, folderId: string | null) => Promise<T>,
): Promise<T> {
  // Most files of a directory find their folder, and do not have to wait for each other.
  const existing = await db.transaction(async (tx) => {
    await lockRoom(tx, roomId, 'share');
    if (start !== null) await assertFolder(tx, roomId, start);
    if (!path.length) return { result: await use(tx, start) };
    const { folderId, found } = await follow(tx, roomId, start, path);
    return found === path.length ? { result: await use(tx, folderId) } : undefined;
  });
  if (existing) return existing.result;
  return db.transaction(async (tx) => {
    // A new transaction, because this lock cannot follow the one above.
    await lockRoom(tx, roomId, 'update');
    if (start !== null) await assertFolder(tx, roomId, start);
    let { folderId, found } = await follow(tx, roomId, start, path);
    const missing = path.slice(found);
    if (missing.length) await assertDepth(tx, folderId, missing.length);
    for (const name of missing) {
      folderId = (await insertFolder(tx, actor, roomId, folderId, name)).id;
    }
    return use(tx, folderId);
  });
}

async function insertFolder(
  tx: Db,
  actor: Actor,
  roomId: string,
  parentId: string | null,
  name: string,
): Promise<Folder> {
  const createdBy = actor.kind === 'user' ? actor.userId : null;
  const [folder] = await tx
    .insert(folders)
    .values({ id: uuidv7(), roomId, parentId, name, createdBy })
    .onConflictDoNothing()
    .returning();
  if (!folder) throw new HttpError('folder_name_taken');
  return folder;
}

export async function createFolder(
  { core, db }: Databases,
  actor: Actor,
  roomId: string,
  { name, parentId = null }: { name: string; parentId?: string | null | undefined },
): Promise<Folder> {
  await authorize(core, actor, roomId, 'member');
  return db.transaction(async (tx) => {
    await lockRoom(tx, roomId, 'update');
    if (parentId !== null) await assertFolder(tx, roomId, parentId);
    await assertDepth(tx, parentId, 1);
    return insertFolder(tx, actor, roomId, parentId, name);
  });
}

/** The folders of a room at every level, in the order in which they were created. */
export async function listFolders(
  { core, db }: Databases,
  actor: Actor,
  roomId: string,
  { limit, cursor }: { limit: number; cursor?: string | undefined },
): Promise<Page<Folder>> {
  await authorize(core, actor, roomId, 'viewer');
  const rows = await db
    .select()
    .from(folders)
    .where(
      and(eq(folders.roomId, roomId), cursor === undefined ? undefined : gt(folders.id, cursor)),
    )
    .orderBy(asc(folders.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}

/** Renames a folder or moves it within its room. */
export async function updateFolder(
  databases: Databases,
  actor: Actor,
  id: string,
  patch: { name?: string | undefined; parentId?: string | null | undefined },
): Promise<Folder> {
  const { folder, role } = await authorizeFolder(databases, actor, id);
  if (!isManager(actor, role)) {
    const isCreator = actor.kind === 'user' && folder.createdBy === actor.userId;
    if (!isCreator || role === 'viewer') throw new CoreError('insufficient_role');
  }
  return inRoomOf(databases.db, folder, async (tx, current) => {
    const { name = current.name, parentId = current.parentId } = patch;
    if (parentId !== null && parentId !== current.parentId) {
      await assertFolder(tx, folder.roomId, parentId);
      const above = await idsAbove(tx, parentId);
      const { rows } = await tx.execute<{ levels: number }>(
        sql`${below(id)} select max(level) as levels from below`,
      );
      if (above.includes(current.id) || above.length + (rows[0]?.levels ?? 1) > MAX_DEPTH) {
        throw new HttpError('invalid_folder_move');
      }
    }
    const [namesake] = await tx
      .select({ id: folders.id })
      .from(folders)
      .where(and(isIn(folder.roomId, parentId), eq(folders.name, name)));
    if (namesake && namesake.id !== current.id) throw new HttpError('folder_name_taken');
    const [updated] = await tx
      .update(folders)
      .set({ name, parentId, updatedAt: now as never })
      .where(eq(folders.id, current.id))
      .returning();
    return updated as Folder;
  });
}

/** Deletes a folder for good, with everything in it. */
export async function deleteFolder(databases: Databases, actor: Actor, id: string): Promise<void> {
  const { folder, role } = await authorizeFolder(databases, actor, id);
  if (role === 'viewer') throw new CoreError('insufficient_role');
  await inRoomOf(databases.db, folder, async (tx) => {
    const inside = sql`folder_id in (${below(id)} select id from below)`;
    if (actor.kind === 'user' && !isManager(actor, role)) {
      // Includes files that still wait for their content.
      const { rowCount } = await tx.execute(sql`
        select from ${files} where ${inside} and uploader_id is distinct from ${actor.userId}
        limit 1`);
      if (rowCount) throw new HttpError('not_file_uploader');
    }
    await removeFiles(tx, inside);
    await tx.delete(folders).where(inArray(folders.id, sql`(${below(id)} select id from below)`));
  });
}

/** Runs a change while no other folder of the room changes and no file is added to them. */
function inRoomOf<T>(
  db: Database,
  { id, roomId }: Folder,
  change: (tx: Db, current: Folder) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await lockRoom(tx, roomId, 'update').catch((error) => {
      throw hideRoom(error, 'folder_not_found');
    });
    // Another request may have changed or deleted it while this one was waiting.
    const [current] = await tx.select().from(folders).where(eq(folders.id, id));
    if (!current) throw notFound();
    return change(tx, current);
  });
}
