import { type Actor, authorize, type Role } from './access.js';
import {
  type Db,
  type Page,
  type PageRequest,
  type Pool,
  pageLimit,
  toPage,
  withTransaction,
} from './db.js';
import { CoreError, FOREIGN_KEY_VIOLATION, hasPgCode } from './errors.js';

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
  const { rows } = await db.query<Member>(
    `select u.id as "userId", u.name, u.avatar_url as "avatarUrl",
       ${actor.kind === 'server' ? 'u.email,' : ''}
       max(m.role) as role,
       max(m.role) filter (where m.room_id = $1) as "directRole"
     from memberships m join users u on u.id = m.user_id
     where m.room_id = any ($2::uuid[]) and m.role is not null
       and ($3::text is null or u.id > $3)
     group by u.id
     order by u.id
     limit $4`,
    [room.id, inherited, page.cursor ?? null, limit + 1],
  );
  return toPage(rows, limit, (member) => member.userId);
}

/** Writes a direct membership without checking the actor. */
export async function writeMembership(
  tx: Db,
  roomId: string,
  userId: string,
  role: Role,
): Promise<void> {
  await tx.query(
    `insert into memberships (room_id, user_id, role, updated_at)
     values ($1, $2, $3, clock_timestamp())
     on conflict (room_id, user_id) do update
       set role = excluded.role, updated_at = excluded.updated_at`,
    [roomId, userId, role],
  );
}

/** Checks that `actor` may add this person, and keeps them from being deleted meanwhile. */
export async function assertCanAdd(tx: Db, actor: Actor, userId: string): Promise<void> {
  const user = await tx.query(
    'select id from users where id = $1 and deleted_at is null for share',
    [userId],
  );
  if (actor.kind === 'server') {
    if (!user.rowCount) throw new CoreError('user_not_found');
    return;
  }
  const inSpace = await tx.query(
    `select 1 from memberships m join rooms r on r.id = m.room_id
     where m.user_id = $1 and m.role is not null and r.space_id = $2 limit 1`,
    [userId, actor.spaceId],
  );
  // One code for both cases: it must not reveal whether the person exists.
  if (!user.rowCount || !inSpace.rowCount) throw new CoreError('user_not_in_space');
}

export async function putMember(
  pool: Pool,
  actor: Actor,
  roomId: string,
  userId: string,
  role: Role,
): Promise<void> {
  try {
    await withTransaction(pool, async (tx) => {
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
  const { rowCount } = await db.query(
    `update memberships set role = null, updated_at = clock_timestamp()
     where room_id = $1 and user_id = $2 and role is not null`,
    [room.id, userId],
  );
  if (!rowCount) throw new CoreError('membership_not_found');
}
