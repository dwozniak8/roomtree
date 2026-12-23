import { and, arrayContains, asc, eq, gt, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import { type Actor, authorize, effectiveRole, lockSpaceOf, type Role } from './access.js';
import { type Database, type Db, type Page, type PageRequest, pageLimit, toPage } from './db.js';
import { CoreError, hasPgCode, UNIQUE_VIOLATION } from './errors.js';
import { lockEvents } from './events.js';
import { assertCanAdd, writeMembership } from './members.js';
import { deletedRooms, events, type Metadata, memberships, now, rooms } from './schema.js';

export interface Room {
  id: string;
  /** Null for a space, and also when the parent is not accessible to the actor. */
  parentId: string | null;
  spaceId: string;
  type: 'space' | 'room' | 'thread';
  name: string;
  isPrivate: boolean;
  externalId: string | null;
  metadata: Metadata;
  createdAt: Date;
  updatedAt: Date;
  /** The actor's role, or null for the server. */
  role: Role | null;
}

export interface SpaceInput {
  name: string;
  externalId?: string | undefined;
  metadata?: Metadata | undefined;
}

export interface ChildInput {
  name: string;
  type?: 'room' | 'thread' | undefined;
  isPrivate?: boolean | undefined;
  metadata?: Metadata | undefined;
  externalId?: string | undefined;
  members?: { userId: string; role: Role }[] | undefined;
}

export interface RoomPatch {
  name?: string | undefined;
  isPrivate?: boolean | undefined;
  metadata?: Metadata | undefined;
}

export const MAX_METADATA_BYTES = 16 * 1024;

const parent = alias(rooms, 'parent');

/** Rooms as seen by a user, or by the server when `userId` is null. */
function selectRooms(db: Db, userId: string | null) {
  return db
    .select({
      id: rooms.id,
      parentId: sql<string | null>`case when ${userId}::text is null
        or ${effectiveRole(userId, parent)} is not null then ${rooms.parentId} end`,
      spaceId: rooms.spaceId,
      type: rooms.type,
      name: rooms.name,
      isPrivate: rooms.isPrivate,
      externalId: rooms.externalId,
      metadata: rooms.metadata,
      createdAt: rooms.createdAt,
      updatedAt: rooms.updatedAt,
      role: effectiveRole(userId, rooms),
    })
    .from(rooms)
    .leftJoin(parent, eq(parent.id, rooms.parentId));
}

function userIdOf(actor: Actor): string | null {
  return actor.kind === 'user' ? actor.userId : null;
}

function afterCursor(page: PageRequest) {
  // A malformed cursor starts from the beginning instead of failing inside PostgreSQL.
  return page.cursor && isUuid(page.cursor) ? gt(rooms.id, page.cursor) : undefined;
}

/** Refuses metadata over 16 KB, or nested too deeply to be stored. */
export function assertMetadataSize(metadata: Metadata): void {
  if (serializedSize(metadata) > MAX_METADATA_BYTES) throw new CoreError('metadata_too_large');
}

/**
 * Later steps serialize the metadata again with more of the stack in use, so this check asks for
 * spare depth: it serializes the value wrapped in that many arrays.
 */
const SPARE_DEPTH = 1_000;

function serializedSize(metadata: Metadata): number {
  let wrapped: unknown = metadata;
  for (let depth = 0; depth < SPARE_DEPTH; depth += 1) wrapped = [wrapped];
  try {
    return Buffer.byteLength(JSON.stringify(wrapped)) - 2 * SPARE_DEPTH;
  } catch (error) {
    // Thousands of nested levels overflow the stack. Such metadata cannot be stored either.
    if (error instanceof RangeError) return Number.POSITIVE_INFINITY;
    throw error;
  }
}

async function readRoom(db: Db, actor: Actor, id: string): Promise<Room> {
  const [room] = await selectRooms(db, userIdOf(actor)).where(eq(rooms.id, id));
  if (!room) throw new CoreError('room_not_found');
  return room;
}

/** Inserts a space. Returns null when `externalId` is already taken. */
export async function insertSpace(db: Db, input: SpaceInput): Promise<string | null> {
  const { name, externalId, metadata = {} } = input;
  assertMetadataSize(metadata);
  const id = uuidv7();
  const { rowCount } = await db
    .insert(rooms)
    .values({
      id,
      spaceId: id,
      accessRootId: id,
      path: [id],
      type: 'space',
      name,
      externalId,
      metadata,
    })
    .onConflictDoNothing({ target: rooms.externalId });
  return rowCount ? id : null;
}

/** Server only: the caller must have verified the server key. */
export async function createSpace(db: Db, input: SpaceInput): Promise<Room> {
  const id = await insertSpace(db, input);
  if (!id) throw new CoreError('external_id_conflict');
  return readRoom(db, { kind: 'server' }, id);
}

/** Server only: the caller must have verified the server key. */
export async function listSpaces(
  db: Db,
  page: PageRequest & { externalId?: string | undefined } = {},
): Promise<Page<Room>> {
  const limit = pageLimit(page);
  const rows = await selectRooms(db, null)
    .where(
      and(
        eq(rooms.type, 'space'),
        page.externalId === undefined ? undefined : eq(rooms.externalId, page.externalId),
        afterCursor(page),
      ),
    )
    .orderBy(asc(rooms.id))
    .limit(limit + 1);
  return toPage(rows, limit, (room) => room.id);
}

export async function getRoom(db: Db, actor: Actor, id: string): Promise<Room> {
  await authorize(db, actor, id, 'viewer');
  return readRoom(db, actor, id);
}

export async function listChildren(
  db: Db,
  actor: Actor,
  id: string,
  page: PageRequest = {},
): Promise<Page<Room>> {
  await authorize(db, actor, id, 'viewer');
  const limit = pageLimit(page);
  const userId = userIdOf(actor);
  const rows = await selectRooms(db, userId)
    .where(
      and(
        eq(rooms.parentId, id),
        userId === null ? undefined : isNotNull(effectiveRole(userId, rooms)),
        afterCursor(page),
      ),
    )
    .orderBy(asc(rooms.id))
    .limit(limit + 1);
  return toPage(rows, limit, (room) => room.id);
}

/**
 * Topmost rooms a user can reach: accessible rooms without an accessible parent.
 * Such a room always has a direct membership, because inheriting access would
 * make its parent accessible too.
 */
export async function listEntryRooms(
  db: Db,
  actor: Extract<Actor, { kind: 'user' }>,
  page: PageRequest = {},
): Promise<Page<Room>> {
  const limit = pageLimit(page);
  const { userId, spaceId } = actor;
  const rows = await selectRooms(db, userId)
    .innerJoin(
      memberships,
      and(
        eq(memberships.roomId, rooms.id),
        eq(memberships.userId, userId),
        isNotNull(memberships.role),
      ),
    )
    .where(
      and(
        eq(rooms.spaceId, spaceId),
        or(isNull(rooms.parentId), isNull(effectiveRole(userId, parent))),
        afterCursor(page),
      ),
    )
    .orderBy(asc(rooms.id))
    .limit(limit + 1);
  return toPage(rows, limit, (room) => room.id);
}

export async function createChild(
  db: Database,
  actor: Actor,
  parentId: string,
  input: ChildInput,
): Promise<Room> {
  if (actor.kind === 'user' && input.externalId !== undefined) {
    throw new CoreError('external_id_not_allowed');
  }
  const { metadata = {}, isPrivate = false } = input;
  assertMetadataSize(metadata);
  try {
    return await db.transaction(async (tx) => {
      await lockSpaceOf(tx, parentId, 'share');
      const parent = await authorize(tx, actor, parentId, 'member');
      const id = uuidv7();
      await tx.insert(rooms).values({
        id,
        parentId: parent.id,
        spaceId: parent.spaceId,
        path: [...parent.path, id],
        accessRootId: isPrivate ? id : parent.accessRootId,
        type: input.type ?? 'room',
        name: input.name,
        isPrivate,
        externalId: input.externalId,
        metadata,
        createdBy: userIdOf(actor),
      });
      for (const member of input.members ?? []) {
        await assertCanAdd(tx, actor, member.userId);
        await writeMembership(tx, id, member.userId, member.role);
      }
      // Written last, so listing the creator among the members cannot lower their role.
      if (actor.kind === 'user') await writeMembership(tx, id, actor.userId, 'admin');
      return readRoom(tx, actor, id);
    });
  } catch (error) {
    if (hasPgCode(error, UNIQUE_VIOLATION)) throw new CoreError('external_id_conflict');
    throw error;
  }
}

export async function updateRoom(
  db: Database,
  actor: Actor,
  id: string,
  patch: RoomPatch,
): Promise<Room> {
  if (patch.metadata) assertMetadataSize(patch.metadata);
  return db.transaction(async (tx) => {
    // Exclusive even for a rename: the room may be the space row itself, and two shared
    // locks upgraded by the update below would deadlock.
    await lockSpaceOf(tx, id, 'update');
    const room = await authorize(tx, actor, id, 'admin');
    if (patch.isPrivate !== undefined && patch.isPrivate !== room.isPrivate) {
      await setPrivacy(tx, actor, room.id, patch.isPrivate);
    }
    await tx
      .update(rooms)
      .set({ name: patch.name, metadata: patch.metadata, updatedAt: now })
      .where(eq(rooms.id, room.id));
    return readRoom(tx, actor, room.id);
  });
}

/** Matches a room and everything below it. */
function insideBranch(id: string) {
  return arrayContains(rooms.path, [id]);
}

async function setPrivacy(tx: Db, actor: Actor, id: string, isPrivate: boolean): Promise<void> {
  const [room] = await tx
    .select({ current: rooms.accessRootId, inherited: parent.accessRootId })
    .from(rooms)
    .leftJoin(parent, eq(parent.id, rooms.parentId))
    .where(eq(rooms.id, id));
  if (!room?.inherited) throw new CoreError('space_cannot_be_private');
  await tx.update(rooms).set({ isPrivate }).where(eq(rooms.id, id));
  // Rooms below another private room keep that room as their access root.
  await tx
    .update(rooms)
    .set({ accessRootId: isPrivate ? id : room.inherited })
    .where(and(insideBranch(id), eq(rooms.accessRootId, room.current)));
  // Without a direct role, the person who closes the room would lock themselves out.
  if (isPrivate && actor.kind === 'user') await writeMembership(tx, id, actor.userId, 'admin');
}

/** Permanently deletes a room with everything below it. */
export async function deleteRoom(db: Database, actor: Actor, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockSpaceOf(tx, id, 'update');
    const room = await authorize(tx, actor, id, 'admin');
    if (actor.kind === 'user') {
      if (room.type === 'space') throw new CoreError('insufficient_role');
      const [hidden] = await tx
        .select({ id: rooms.id })
        .from(rooms)
        .where(and(insideBranch(id), isNull(effectiveRole(actor.userId, rooms))))
        .limit(1);
      if (hidden) throw new CoreError('contains_private_rooms');
    }
    await tx.execute(sql`
      insert into ${deletedRooms} (id, external_id, deleted_at)
      select ${rooms.id}, ${rooms.externalId}, ${now} from ${rooms} where ${insideBranch(id)}`);
    await lockEvents(tx);
    await tx.execute(sql`
      insert into ${events} (type, payload)
      select 'room.deleted', jsonb_build_object('roomId', ${rooms.id}, 'spaceId', ${rooms.spaceId})
      from ${rooms} where ${insideBranch(id)} order by ${rooms.id}`);
    await tx.delete(rooms).where(insideBranch(id));
  });
}
