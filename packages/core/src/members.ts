import { and, asc, eq, gt, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm';
import { type Actor, authorize, type Role } from './access.js';
import { type Database, type Db, type Page, type PageRequest, pageLimit, toPage } from './db.js';
import { CoreError, FOREIGN_KEY_VIOLATION, hasPgCode } from './errors.js';
import { memberships, now, rooms, users } from './schema.js';

export interface Member {
  userId: string;
  name: string;
  avatarUrl: string | null;
  /** Present only for the server. */
  email?: string | null;
  /** Effective role, including inherited ones. */
  role: Role;
  /** Role set in this very room, or null when access is only inherited. */
  directRole: Role | null;
}

export async function listMembers(
  db: Db,
  actor: Actor,
  roomId: string,
  page: PageRequest = {},
): Promise<Page<Member>> {
  const room = await authorize(db, actor, roomId, 'viewer');
  const limit = pageLimit(page);
  const inherited = room.path.slice(room.path.indexOf(room.accessRootId));
  const rows = await db
    .select({
      userId: users.id,
      name: users.name,
      avatarUrl: users.avatarUrl,
      ...(actor.kind === 'server' ? { email: users.email } : {}),
      role: sql<Role>`${max(memberships.role)}`,
      directRole: sql<Role | null>`max(${memberships.role})
        filter (where ${memberships.roomId} = ${room.id})`,
    })
    .from(memberships)
    .innerJoin(users, eq(users.id, memberships.userId))
    .where(
      and(
        inArray(memberships.roomId, inherited),
        isNotNull(memberships.role),
        page.cursor === undefined ? undefined : gt(users.id, page.cursor),
      ),
    )
    .groupBy(users.id)
    .orderBy(asc(users.id))
    .limit(limit + 1);
  return toPage(rows, limit, (member) => member.userId);
}

/** For an update of a membership: a person who already has a role keeps their time of adding. */
export const keepAddedAt = sql`case when ${memberships.role} is null then ${now}
  else ${memberships.addedAt} end`;

/** Writes a direct membership without checking the actor. */
export async function writeMembership(
  tx: Db,
  roomId: string,
  userId: string,
  role: Role,
): Promise<void> {
  await tx
    .insert(memberships)
    .values({ roomId, userId, role, updatedAt: now })
    .onConflictDoUpdate({
      target: [memberships.roomId, memberships.userId],
      set: { role, updatedAt: now, addedAt: keepAddedAt },
    });
}

/** Checks that `actor` may add this person, and keeps them from being deleted meanwhile. */
export async function assertCanAdd(tx: Db, actor: Actor, userId: string): Promise<void> {
  const [user] = await tx
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .for('share');
  if (actor.kind === 'server') {
    if (!user) throw new CoreError('user_not_found');
    return;
  }
  const [inSpace] = await tx
    .select({ roomId: memberships.roomId })
    .from(memberships)
    .innerJoin(rooms, eq(rooms.id, memberships.roomId))
    .where(
      and(
        eq(memberships.userId, userId),
        isNotNull(memberships.role),
        eq(rooms.spaceId, actor.spaceId),
      ),
    )
    .limit(1);
  // One code for both cases: it must not reveal whether the person exists.
  if (!user || !inSpace) throw new CoreError('user_not_in_space');
}

export async function putMember(
  db: Database,
  actor: Actor,
  roomId: string,
  userId: string,
  role: Role,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      const room = await authorize(tx, actor, roomId, 'admin');
      await assertCanAdd(tx, actor, userId);
      await writeMembership(tx, room.id, userId, role);
    });
  } catch (error) {
    // The room was deleted between the check and the write.
    if (hasPgCode(error, FOREIGN_KEY_VIOLATION)) throw new CoreError('room_not_found');
    throw error;
  }
}

export async function removeMember(
  db: Db,
  actor: Actor,
  roomId: string,
  userId: string,
): Promise<void> {
  const room = await authorize(db, actor, roomId, 'admin');
  const { rowCount } = await db
    .update(memberships)
    .set({ role: null, updatedAt: now })
    .where(
      and(
        eq(memberships.roomId, room.id),
        eq(memberships.userId, userId),
        isNotNull(memberships.role),
      ),
    );
  if (!rowCount) throw new CoreError('membership_not_found');
}
