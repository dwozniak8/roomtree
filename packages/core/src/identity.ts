import type { PoolClient } from 'pg';
import { validate as isUuid } from 'uuid';
import type { Actor, Role } from './access.js';
import { type Db, type Pool, withTransaction } from './db.js';
import { CoreError, FOREIGN_KEY_VIOLATION, hasPgCode } from './errors.js';
import { insertSpace } from './rooms.js';

/** Claims of a token whose signature, issuer, audience and expiry are already verified. */
export interface TokenClaims {
  sub: string;
  roomId: string;
  name: string;
  /** Seconds since the Unix epoch. */
  iat: number;
  role?: Role | undefined;
  roomName?: string | undefined;
  email?: string | undefined;
  avatarUrl?: string | undefined;
}

export interface Identity {
  actor: Extract<Actor, { kind: 'user' }>;
  /** Roomtree ID of the starting room. It does not imply access to that room. */
  roomId: string;
}

/** Turns verified claims into an actor, creating the user, space and membership if needed. */
export async function resolveIdentity(pool: Pool, claims: TokenClaims): Promise<Identity> {
  try {
    return await withTransaction(pool, async (tx) => {
      await syncUser(tx, claims);
      const room = (await findRoom(tx, claims.roomId)) ?? (await createFromToken(tx, claims));
      if (claims.role) await applyRole(tx, room.id, claims, claims.role);
      return {
        actor: { kind: 'user', userId: claims.sub, spaceId: room.spaceId },
        roomId: room.id,
      };
    });
  } catch (error) {
    // The room was deleted while its membership was being written.
    if (hasPgCode(error, FOREIGN_KEY_VIOLATION)) throw new CoreError('token_room_not_found');
    throw error;
  }
}

async function syncUser(tx: PoolClient, claims: TokenClaims): Promise<void> {
  const read = () =>
    tx.query<{ disabled: boolean; deleted: boolean; stale: boolean }>(
      `select disabled_at is not null as disabled, deleted_at is not null as deleted,
         profile_updated_at < to_timestamp($2) as stale
       from users where id = $1`,
      [claims.sub, claims.iat],
    );
  const profile = [claims.sub, claims.name, claims.email ?? null, claims.avatarUrl ?? null];
  let user = (await read()).rows[0];
  if (!user) {
    await tx.query(
      `insert into users (id, name, email, avatar_url, profile_updated_at)
       values ($1, $2, $3, $4, to_timestamp($5)) on conflict (id) do nothing`,
      [...profile, claims.iat],
    );
    user = (await read()).rows[0];
  }
  if (!user || user.deleted) throw new CoreError('user_deleted');
  if (user.disabled) throw new CoreError('user_disabled');
  if (!user.stale) return;
  // The conditions are repeated because a concurrent request may have changed the row.
  await tx.query(
    `update users set name = $2, email = coalesce($3, email),
       avatar_url = coalesce($4, avatar_url), profile_updated_at = to_timestamp($5)
     where id = $1 and deleted_at is null and profile_updated_at < to_timestamp($5)`,
    [...profile, claims.iat],
  );
}

interface FoundRoom {
  id: string;
  spaceId: string;
}

async function findRoom(db: Db, roomId: string): Promise<FoundRoom | undefined> {
  const { rows } = await db.query<FoundRoom>(
    `select id, space_id as "spaceId" from rooms
     where external_id = $1 or id = $2
     order by (external_id = $1) desc nulls last limit 1`,
    [roomId, isUuid(roomId) ? roomId : null],
  );
  return rows[0];
}

async function createFromToken(tx: PoolClient, claims: TokenClaims): Promise<FoundRoom> {
  if (!claims.role) throw new CoreError('token_room_not_found');
  const deleted = await tx.query(
    `select 1 from deleted_rooms
     where id = $2 or (external_id = $1 and deleted_at >= to_timestamp($3)) limit 1`,
    [claims.roomId, isUuid(claims.roomId) ? claims.roomId : null, claims.iat],
  );
  if (deleted.rowCount) throw new CoreError('token_room_not_found');
  const id = await insertSpace(tx, {
    name: claims.roomName ?? claims.roomId,
    externalId: claims.roomId,
  });
  if (id) return { id, spaceId: id };
  // A concurrent request created the space first.
  const existing = await findRoom(tx, claims.roomId);
  if (!existing) throw new CoreError('token_room_not_found');
  return existing;
}

/** The latest change wins, so a token only applies when it is newer than the membership. */
async function applyRole(
  tx: PoolClient,
  roomId: string,
  claims: TokenClaims,
  role: Role,
): Promise<void> {
  const current = await tx.query(
    `select 1 from memberships
     where room_id = $1 and user_id = $2 and updated_at >= to_timestamp($3)`,
    [roomId, claims.sub, claims.iat],
  );
  if (current.rowCount) return;
  // Keeps the user from being deleted before the membership is written.
  const user = await tx.query(
    'select 1 from users where id = $1 and deleted_at is null for share',
    [claims.sub],
  );
  if (!user.rowCount) throw new CoreError('user_deleted');
  await tx.query(
    `insert into memberships (room_id, user_id, role, updated_at)
     values ($1, $2, $3, to_timestamp($4))
     on conflict (room_id, user_id) do update
       set role = excluded.role, updated_at = excluded.updated_at
       where memberships.updated_at < excluded.updated_at`,
    [roomId, claims.sub, role, claims.iat],
  );
}
