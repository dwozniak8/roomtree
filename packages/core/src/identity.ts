import { and, eq, gte, isNull, lt, or, sql } from 'drizzle-orm';
import { validate as isUuid } from 'uuid';
import type { Actor, Role } from './access.js';
import type { Database, Db } from './db.js';
import { CoreError, FOREIGN_KEY_VIOLATION, hasPgCode } from './errors.js';
import { keepAddedAt } from './members.js';
import { insertSpace } from './rooms.js';
import { deletedRooms, memberships, rooms, users } from './schema.js';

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
export async function resolveIdentity(db: Database, claims: TokenClaims): Promise<Identity> {
  try {
    return await db.transaction(async (tx) => {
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

function issuedAt(claims: TokenClaims): Date {
  return new Date(claims.iat * 1000);
}

async function syncUser(tx: Db, claims: TokenClaims): Promise<void> {
  const { sub: id, name, email, avatarUrl } = claims;
  const profile = { name, email, avatarUrl, profileUpdatedAt: issuedAt(claims) };
  const isStale = lt(users.profileUpdatedAt, profile.profileUpdatedAt);
  const read = async () => {
    const [user] = await tx
      .select({
        disabledAt: users.disabledAt,
        deletedAt: users.deletedAt,
        stale: sql<boolean>`${isStale}`,
      })
      .from(users)
      .where(eq(users.id, id));
    return user;
  };
  let user = await read();
  if (!user) {
    await tx
      .insert(users)
      .values({ id, ...profile })
      .onConflictDoNothing();
    user = await read();
  }
  if (!user || user.deletedAt) throw new CoreError('user_deleted');
  if (user.disabledAt) throw new CoreError('user_disabled');
  if (!user.stale) return;
  // The conditions are repeated because a concurrent request may have changed the row.
  // Drizzle skips undefined values, so a missing claim does not clear the stored one.
  await tx
    .update(users)
    .set(profile)
    .where(and(eq(users.id, id), isNull(users.deletedAt), isStale));
}

interface FoundRoom {
  id: string;
  spaceId: string;
}

async function findRoom(db: Db, roomId: string): Promise<FoundRoom | undefined> {
  const byExternalId = eq(rooms.externalId, roomId);
  const [room] = await db
    .select({ id: rooms.id, spaceId: rooms.spaceId })
    .from(rooms)
    .where(or(byExternalId, isUuid(roomId) ? eq(rooms.id, roomId) : undefined))
    .orderBy(sql`${byExternalId} desc nulls last`)
    .limit(1);
  return room;
}

async function createFromToken(tx: Db, claims: TokenClaims): Promise<FoundRoom> {
  if (!claims.role) throw new CoreError('token_room_not_found');
  const { roomId } = claims;
  const [deleted] = await tx
    .select({ id: deletedRooms.id })
    .from(deletedRooms)
    .where(
      or(
        isUuid(roomId) ? eq(deletedRooms.id, roomId) : undefined,
        and(eq(deletedRooms.externalId, roomId), gte(deletedRooms.deletedAt, issuedAt(claims))),
      ),
    )
    .limit(1);
  if (deleted) throw new CoreError('token_room_not_found');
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
async function applyRole(tx: Db, roomId: string, claims: TokenClaims, role: Role): Promise<void> {
  const updatedAt = issuedAt(claims);
  const [current] = await tx
    .select({ roomId: memberships.roomId })
    .from(memberships)
    .where(
      and(
        eq(memberships.roomId, roomId),
        eq(memberships.userId, claims.sub),
        gte(memberships.updatedAt, updatedAt),
      ),
    );
  if (current) return;
  // Keeps the user from being deleted before the membership is written.
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, claims.sub), isNull(users.deletedAt)))
    .for('share');
  if (!user) throw new CoreError('user_deleted');
  await tx
    .insert(memberships)
    .values({ roomId, userId: claims.sub, role, updatedAt })
    .onConflictDoUpdate({
      target: [memberships.roomId, memberships.userId],
      set: { role, updatedAt, addedAt: keepAddedAt },
      setWhere: lt(memberships.updatedAt, updatedAt),
    });
}
