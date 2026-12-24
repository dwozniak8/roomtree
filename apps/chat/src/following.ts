import {
  type Actor,
  accessibleRooms,
  authorize,
  CoreError,
  type Database,
  type Db,
  directRooms,
  type Page,
  usersWithAccess,
} from '@roomtree/core';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { publish } from './live/notices.js';
import { lockRoom } from './numbers.js';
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

/** The latest number of the room when the person was added to it, which is where they start. */
const numberAt = (roomId: SQL, time: SQL) => sql`coalesce((
  select m.number from messages m where m.room_id = ${roomId} and m.created_at <= ${time}
  order by m.created_at desc, m.number desc limit 1
), 0)`;

/**
 * Starts following. Someone who has read nothing gets a read position: the time they were added,
 * if they have a direct role in the room, and otherwise `readNumber`.
 */
export async function follow(
  tx: Db,
  roomId: string,
  userId: string,
  addedAt: Date | null,
  readNumber: number,
): Promise<void> {
  const start = addedAt
    ? sql`least(${numberAt(sql`${roomId}::uuid`, sql`${addedAt.toISOString()}::timestamptz`)},
        ${readNumber}::bigint)`
    : sql`${readNumber}::bigint`;
  await tx
    .insert(roomUsers)
    .values({ roomId, userId, following: true, readNumber: start })
    .onConflictDoUpdate({
      target: [roomUsers.roomId, roomUsers.userId],
      set: {
        following: true,
        readNumber: sql`coalesce(${roomUsers.readNumber}, excluded.read_number)`,
      },
    });
}

export async function setFollowing(
  core: Db,
  db: Database,
  actor: User,
  roomId: string,
  following: boolean,
): Promise<void> {
  const { userId } = actor;
  await authorize(core, actor, roomId, 'viewer');
  const [access] = following ? await usersWithAccess(core, roomId, [userId]) : [];
  await db.transaction(async (tx) => {
    const last = await lockRoom(tx, roomId);
    if (following) {
      await follow(tx, roomId, userId, access?.addedAt ?? null, last);
    } else {
      await tx
        .insert(roomUsers)
        .values({ roomId, userId, following })
        .onConflictDoUpdate({ target: [roomUsers.roomId, roomUsers.userId], set: { following } });
    }
    await publish(tx, { type: 'person', roomId, userId });
  });
}

/** The position only moves forward, and never past the latest number of the room. */
export async function markRead(
  core: Db,
  db: Database,
  actor: User,
  roomId: string,
  number: number,
): Promise<void> {
  await authorize(core, actor, roomId, 'viewer');
  await db.transaction(async (tx) => {
    // A shared lock is enough to wait for a deletion, and lets many people read at once.
    const [state] = await tx
      .select({ lastNumber: roomState.lastNumber, deletedAt: roomState.deletedAt })
      .from(roomState)
      .where(eq(roomState.roomId, roomId))
      .for('share');
    // Nothing was ever sent here, so there is nothing to read.
    if (!state) return;
    if (state.deletedAt) throw new CoreError('room_not_found');
    const { userId } = actor;
    const readNumber = Math.min(number, state.lastNumber);
    const moved = await tx
      .insert(roomUsers)
      .values({ roomId, userId, readNumber })
      .onConflictDoUpdate({
        target: [roomUsers.roomId, roomUsers.userId],
        set: { readNumber },
        setWhere: sql`coalesce(${roomUsers.readNumber}, -1) < ${readNumber}::bigint`,
      })
      .returning({ userId: roomUsers.userId });
    if (moved.length) await publish(tx, { type: 'person', roomId, userId });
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

  const rows = await countUnread(
    db,
    sql`select r.*, ${userId} as user_id
      from unnest(${sql.param(ids)}::uuid[], ${sql.param(times)}::timestamptz[]) as r (room_id, since)`,
    sql`where unread.unread > 0
      and r.room_id > ${page.cursor ?? '00000000-0000-0000-0000-000000000000'}::uuid
      order by r.room_id
      limit ${page.limit + 1}`,
  );
  const items = rows.slice(0, page.limit).map(({ userId: _, isFollowing: __, ...item }) => item);
  return { items, nextCursor: rows.length > page.limit ? (items.at(-1)?.roomId ?? null) : null };
}

/**
 * What the people who follow a room have not read there, also when it is nothing. `readers` can read
 * the room, with the time they got a direct role in it. Those in `always` are in the result also
 * when they do not follow it, and then have nothing unread.
 */
export async function unreadOf(
  db: Db,
  roomId: string,
  readers: { userId: string; addedAt: Date | null }[],
  always: string[],
): Promise<(UnreadRoom & { userId: string })[]> {
  const ids = readers.map(({ userId }) => userId);
  const times = readers.map(({ addedAt }) => addedAt?.toISOString() ?? null);
  const rows = await countUnread(
    db,
    sql`select ${roomId}::uuid as room_id, r.*
      from unnest(${sql.param(times)}::timestamptz[], ${sql.param(ids)}::text[]) as r (since, user_id)`,
    sql`where ${follows} or r.user_id = any (${sql.param(always)}::text[])`,
  );
  return rows.map(({ isFollowing, ...row }) =>
    isFollowing ? row : { ...row, unreadCount: 0, mentionCount: 0 },
  );
}

/** Without a choice of their own, people follow the rooms in which they have a direct role. */
const follows = sql`coalesce(u.following, r.since is not null)`;

/**
 * Counts for each row of `pairs`, which has a `room_id`, a `user_id` and the time `since` they have
 * a direct role in the room, or null.
 */
async function countUnread(
  db: Db,
  pairs: SQL,
  rest: SQL,
): Promise<(UnreadRoom & { userId: string; isFollowing: boolean })[]> {
  const isUnread = sql`m.room_id = r.room_id and m.deleted_at is null
    and m.author_id is distinct from r.user_id and m.number > start.number`;
  const { rows } = await db.execute<
    Record<'room_id' | 'user_id' | 'unread' | 'mentioned' | 'last', string> & { follows: boolean }
  >(sql`
    select r.room_id, r.user_id, ${follows} as follows, s.last_number as last, unread.unread, mentioned.mentioned
    from (${pairs}) r
    join room_state s on s.room_id = r.room_id and s.deleted_at is null
    left join room_users u on u.room_id = r.room_id and u.user_id = r.user_id
    cross join lateral (
      select coalesce(u.read_number, ${numberAt(sql`r.room_id`, sql`r.since`)}) as number
    ) start
    cross join lateral (
      select count(*) as unread
      from (select 1 from messages m where ${isUnread} limit ${MAX_COUNT}) x
    ) unread
    cross join lateral (
      select count(*) as mentioned
      from (
        select 1 from messages m
        join mentions n on n.message_id = m.id and n.user_id = r.user_id
        where ${isUnread} limit ${MAX_COUNT}
      ) x
    ) mentioned
    ${rest}`);
  return rows.map((row) => ({
    roomId: row.room_id,
    userId: row.user_id,
    isFollowing: row.follows,
    unreadCount: Number(row.unread),
    mentionCount: Number(row.mentioned),
    lastNumber: Number(row.last),
  }));
}
