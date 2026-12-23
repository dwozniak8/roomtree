import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import { type Actor, authorize, lockSpaceOf, type Role } from './access.js';
import {
  type Db,
  type Page,
  type PageRequest,
  type Pool,
  pageLimit,
  toPage,
  withTransaction,
} from './db.js';
import { CoreError, hasPgCode, UNIQUE_VIOLATION } from './errors.js';
import { lockEvents } from './events.js';
import { assertCanAdd, writeMembership } from './members.js';

export type Metadata = Record<string, unknown>;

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

// $1 is always the user ID, or null for the server.
const SELECT_ROOM = `
  select r.id, r.space_id as "spaceId", r.type, r.name, r.is_private as "isPrivate",
    r.external_id as "externalId", r.metadata,
    r.created_at as "createdAt", r.updated_at as "updatedAt",
    effective_role($1, r.path, r.access_root_id) as role,
    case when $1::text is null
        or effective_role($1, parent.path, parent.access_root_id) is not null
      then r.parent_id end as "parentId"
  from rooms r left join rooms parent on parent.id = r.parent_id`;

function userIdOf(actor: Actor): string | null {
  return actor.kind === 'user' ? actor.userId : null;
}

function roomCursor(page: PageRequest): string | null {
  // A malformed cursor starts from the beginning instead of failing inside PostgreSQL.
  return page.cursor && isUuid(page.cursor) ? page.cursor : null;
}

function serializeMetadata(metadata: Metadata): string {
  const json = JSON.stringify(metadata);
  if (Buffer.byteLength(json) > MAX_METADATA_BYTES) throw new CoreError('metadata_too_large');
  return json;
}

async function readRoom(db: Db, actor: Actor, id: string): Promise<Room> {
  const { rows } = await db.query<Room>(`${SELECT_ROOM} where r.id = $2`, [userIdOf(actor), id]);
  if (!rows[0]) throw new CoreError('room_not_found');
  return rows[0];
}

/** Inserts a space. Returns null when `externalId` is already taken. */
export async function insertSpace(db: Db, input: SpaceInput): Promise<string | null> {
  const id = uuidv7();
  const { rowCount } = await db.query(
    `insert into rooms (id, space_id, access_root_id, path, type, name, external_id, metadata)
     values ($1, $1, $1, array[$1::uuid], 'space', $2, $3, $4)
     on conflict (external_id) do nothing`,
    [id, input.name, input.externalId ?? null, serializeMetadata(input.metadata ?? {})],
  );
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
  const { rows } = await db.query<Room>(
    `${SELECT_ROOM}
     where r.type = 'space'
       and ($2::text is null or r.external_id = $2)
       and ($3::uuid is null or r.id > $3)
     order by r.id limit $4`,
    [null, page.externalId ?? null, roomCursor(page), limit + 1],
  );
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
  const { rows } = await db.query<Room>(
    `${SELECT_ROOM}
     where r.parent_id = $2
       and ($1::text is null or effective_role($1, r.path, r.access_root_id) is not null)
       and ($3::uuid is null or r.id > $3)
     order by r.id limit $4`,
    [userIdOf(actor), id, roomCursor(page), limit + 1],
  );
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
  const { rows } = await db.query<Room>(
    `${SELECT_ROOM}
     join memberships direct on direct.room_id = r.id
       and direct.user_id = $1 and direct.role is not null
     where r.space_id = $2
       and (r.parent_id is null
         or effective_role($1, parent.path, parent.access_root_id) is null)
       and ($3::uuid is null or r.id > $3)
     order by r.id limit $4`,
    [actor.userId, actor.spaceId, roomCursor(page), limit + 1],
  );
  return toPage(rows, limit, (room) => room.id);
}

export async function createChild(
  pool: Pool,
  actor: Actor,
  parentId: string,
  input: ChildInput,
): Promise<Room> {
  if (actor.kind === 'user' && input.externalId !== undefined) {
    throw new CoreError('external_id_not_allowed');
  }
  const metadata = serializeMetadata(input.metadata ?? {});
  try {
    return await withTransaction(pool, async (tx) => {
      await lockSpaceOf(tx, parentId, 'share');
      const parent = await authorize(tx, actor, parentId, 'member');
      const id = uuidv7();
      const isPrivate = input.isPrivate ?? false;
      await tx.query(
        `insert into rooms (id, parent_id, space_id, path, access_root_id, type, name,
           is_private, external_id, metadata, created_by)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          id,
          parent.id,
          parent.spaceId,
          [...parent.path, id],
          isPrivate ? id : parent.accessRootId,
          input.type ?? 'room',
          input.name,
          isPrivate,
          input.externalId ?? null,
          metadata,
          userIdOf(actor),
        ],
      );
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
  pool: Pool,
  actor: Actor,
  id: string,
  patch: RoomPatch,
): Promise<Room> {
  const metadata = patch.metadata === undefined ? null : serializeMetadata(patch.metadata);
  return withTransaction(pool, async (tx) => {
    // Exclusive even for a rename: the room may be the space row itself, and two shared
    // locks upgraded by the update below would deadlock.
    await lockSpaceOf(tx, id, 'update');
    const room = await authorize(tx, actor, id, 'admin');
    if (patch.isPrivate !== undefined && patch.isPrivate !== room.isPrivate) {
      await setPrivacy(tx, actor, room.id, patch.isPrivate);
    }
    await tx.query(
      `update rooms set name = coalesce($2, name), metadata = coalesce($3::jsonb, metadata),
         updated_at = clock_timestamp()
       where id = $1`,
      [room.id, patch.name ?? null, metadata],
    );
    return readRoom(tx, actor, room.id);
  });
}

async function setPrivacy(tx: Db, actor: Actor, id: string, isPrivate: boolean): Promise<void> {
  const { rows } = await tx.query<{ type: string; current: string; inherited: string | null }>(
    `select r.type, r.access_root_id as current, parent.access_root_id as inherited
     from rooms r left join rooms parent on parent.id = r.parent_id where r.id = $1`,
    [id],
  );
  const room = rows[0];
  if (!room?.inherited) throw new CoreError('space_cannot_be_private');
  await tx.query('update rooms set is_private = $2 where id = $1', [id, isPrivate]);
  // Rooms below another private room keep that room as their access root.
  await tx.query(
    `update rooms set access_root_id = $2
     where path @> array[$1::uuid] and access_root_id = $3`,
    [id, isPrivate ? id : room.inherited, room.current],
  );
  // Without a direct role, the person who closes the room would lock themselves out.
  if (isPrivate && actor.kind === 'user') await writeMembership(tx, id, actor.userId, 'admin');
}

/** Permanently deletes a room with everything below it. */
export async function deleteRoom(pool: Pool, actor: Actor, id: string): Promise<void> {
  await withTransaction(pool, async (tx) => {
    await lockSpaceOf(tx, id, 'update');
    const room = await authorize(tx, actor, id, 'admin');
    if (actor.kind === 'user') {
      if (room.type === 'space') throw new CoreError('insufficient_role');
      const hidden = await tx.query(
        `select 1 from rooms
         where path @> array[$1::uuid] and effective_role($2, path, access_root_id) is null
         limit 1`,
        [id, actor.userId],
      );
      if (hidden.rowCount) throw new CoreError('contains_private_rooms');
    }
    await tx.query(
      `insert into deleted_rooms (id, external_id, deleted_at)
       select id, external_id, clock_timestamp() from rooms where path @> array[$1::uuid]`,
      [id],
    );
    await lockEvents(tx);
    await tx.query(
      `insert into events (type, payload)
       select 'room.deleted', jsonb_build_object('roomId', id, 'spaceId', space_id)
       from rooms where path @> array[$1::uuid] order by id`,
      [id],
    );
    await tx.query('delete from rooms where path @> array[$1::uuid]', [id]);
  });
}
