import {
  type Actor,
  accessibleRooms,
  authorize,
  type Db,
  directRooms,
  type Page,
  usersWithAccess,
} from '@roomtree/core';
import { and, eq, sql } from 'drizzle-orm';
import { roomState, roomUsers } from './schema.js';

type User = Extract<Actor, { kind: 'user' }>;

/** Counting stops here, so 100 means "100 or more". */
const MAX_COUNT = 100;

export interface UnreadRoom {
  roomId: string;
  unreadCount: number;
  mentionCount: number;
  lastNumber: number;
}

/** Sending moves the read position to the message and starts following, unless they stopped. */
export async function followAsAuthor(
  tx: Db,
  roomId: string,
  userId: string,
  number: number,
): Promise<void> {
  await tx
    .insert(roomUsers)
    .values({ roomId, userId, following: true, readNumber: number })
    .onConflictDoUpdate({
      target: [roomUsers.roomId, roomUsers.userId],
      set: { following: sql`coalesce(${roomUsers.following}, true)`, readNumber: number },
    });
}

/**
 * Starts following. `readNumber` applies only to someone who has read nothing and did not follow
 * the room through a direct role. For them, unread messages start at the time they were added.
 */
export async function follow(
  tx: Db,
  roomId: string,
  userId: string,
  isDirect: boolean,
  readNumber: number,
): Promise<void> {
  const start = isDirect ? null : readNumber;
  await tx
    .insert(roomUsers)
    .values({ roomId, userId, following: true, readNumber: start })
    .onConflictDoUpdate({
      target: [roomUsers.roomId, roomUsers.userId],
      set: {
        following: true,
        readNumber: sql`coalesce(${roomUsers.readNumber}, ${start}::bigint)`,
      },
    });
}

async function lastNumberOf(db: Db, roomId: string): Promise<number> {
  const [state] = await db
    .select({ lastNumber: roomState.lastNumber })
    .from(roomState)
    .where(eq(roomState.roomId, roomId));
  return state?.lastNumber ?? 0;
}

export async function setFollowing(
  core: Db,
  db: Db,
  actor: User,
  roomId: string,
  following: boolean,
): Promise<void> {
  const { userId } = actor;
  await authorize(core, actor, roomId, 'viewer');
  if (following) {
    const [access] = await usersWithAccess(core, roomId, [userId]);
    await follow(db, roomId, userId, Boolean(access?.addedAt), await lastNumberOf(db, roomId));
    return;
  }
  await db
    .insert(roomUsers)
    .values({ roomId, userId, following })
    .onConflictDoUpdate({ target: [roomUsers.roomId, roomUsers.userId], set: { following } });
}

/** The position only moves forward, and never past the latest number of the room. */
export async function markRead(
  core: Db,
  db: Db,
  actor: User,
  roomId: string,
  number: number,
): Promise<void> {
  await authorize(core, actor, roomId, 'viewer');
  const readNumber = Math.min(number, await lastNumberOf(db, roomId));
  await db
    .insert(roomUsers)
    .values({ roomId, userId: actor.userId, readNumber })
    .onConflictDoUpdate({
      target: [roomUsers.roomId, roomUsers.userId],
      set: { readNumber: sql`greatest(${roomUsers.readNumber}, ${readNumber}::bigint)` },
    });
}

/** Followed rooms with something unread, ordered by room ID. */
export async function listUnread(
  core: Db,
  db: Db,
  actor: User,
  page: { limit: number; cursor?: string | undefined },
): Promise<Page<UnreadRoom>> {
  const { userId } = actor;
  const [direct, chosen] = await Promise.all([
    directRooms(core, actor),
    db
      .select({ roomId: roomUsers.roomId, following: roomUsers.following })
      .from(roomUsers)
      .where(and(eq(roomUsers.userId, userId), sql`${roomUsers.following} is not null`)),
  ]);
  const stopped = new Set(chosen.filter((row) => !row.following).map((row) => row.roomId));
  const since = new Map<string, Date | null>();
  const followed = chosen.filter((row) => row.following).map((row) => row.roomId);
  for (const roomId of await accessibleRooms(core, actor, followed)) since.set(roomId, null);
  for (const { roomId, addedAt } of direct) {
    if (!stopped.has(roomId)) since.set(roomId, addedAt);
  }
  const ids = [...since.keys()];
  const times = [...since.values()].map((time) => time?.toISOString() ?? null);

  const unread = sql`m.room_id = r.room_id and m.deleted_at is null
    and m.author_id is distinct from ${userId}
    and case when u.read_number is null then m.created_at > r.since
      else m.number > u.read_number end`;
  const { rows } = await db.execute<
    Record<'room_id' | 'unread' | 'mentioned' | 'last', string>
  >(sql`
    select r.room_id, s.last_number as last, a.unread, b.mentioned
    from unnest(${sql.param(ids)}::uuid[], ${sql.param(times)}::timestamptz[]) as r (room_id, since)
    join room_state s on s.room_id = r.room_id and s.deleted_at is null
    left join room_users u on u.room_id = r.room_id and u.user_id = ${userId}
    cross join lateral (
      select count(*) as unread
      from (select 1 from messages m where ${unread} limit ${MAX_COUNT}) x
    ) a
    cross join lateral (
      select count(*) as mentioned
      from (
        select 1 from messages m
        join mentions n on n.message_id = m.id and n.user_id = ${userId}
        where ${unread} limit ${MAX_COUNT}
      ) x
    ) b
    where a.unread > 0 and r.room_id > ${page.cursor ?? '00000000-0000-0000-0000-000000000000'}::uuid
    order by r.room_id
    limit ${page.limit + 1}`);
  const items = rows.slice(0, page.limit).map((row) => ({
    roomId: row.room_id,
    unreadCount: Number(row.unread),
    mentionCount: Number(row.mentioned),
    lastNumber: Number(row.last),
  }));
  return { items, nextCursor: rows.length > page.limit ? (items.at(-1)?.roomId ?? null) : null };
}
