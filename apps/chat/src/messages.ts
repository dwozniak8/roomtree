import {
  type Actor,
  assertMetadataSize,
  authorize,
  CoreError,
  createChild,
  type Database,
  type Db,
  fitting,
  getRoom,
  getUser,
  jsonSize,
  type Page,
  type Role,
  type Room,
  type RoomAccess,
  usersWithAccess,
} from '@roomtree/core';
import { authorizeThing, findReadable, HttpError, hideRoom } from '@roomtree/service-kit';
import { and, asc, desc, eq, gt, inArray, lt, type SQL, sql } from 'drizzle-orm';
import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import { follow, followAsAuthor } from './following.js';
import { lastNumberOf, lockRoom, takeNumber } from './numbers.js';
import { mentions, messages, now } from './schema.js';

export interface Databases {
  core: Database;
  db: Database;
}

type Metadata = Record<string, unknown>;
type Attachments = { type: string; id: string }[];

export interface MessageInput {
  text: string;
  mentions: string[];
  attachments: Attachments;
  metadata?: Metadata | null | undefined;
  clientId?: string | undefined;
  /** For the server only. */
  authorId?: string | undefined;
}

export interface MessagePatch {
  text?: string | undefined;
  mentions?: string[] | undefined;
  attachments?: Attachments | undefined;
  metadata?: Metadata | null | undefined;
}

const fields = {
  id: messages.id,
  roomId: messages.roomId,
  number: messages.number,
  changeNumber: messages.changeNumber,
  authorId: messages.authorId,
  clientId: messages.clientId,
  text: messages.text,
  metadata: messages.metadata,
  // While chat is updated, a replica of the version before attachments can delete a message and
  // leave them behind.
  attachments: sql<Attachments>`case when ${messages.deletedAt} is null
    then ${messages.attachments} else '[]'::jsonb end`,
  mentions: sql<string[]>`array(
    select ${mentions.userId} from ${mentions}
    where ${mentions.messageId} = ${messages.id} order by ${mentions.userId}
  )`,
  threadId: messages.threadId,
  createdAt: messages.createdAt,
  editedAt: messages.editedAt,
  deletedAt: messages.deletedAt,
};

const select = (db: Db) => db.select(fields).from(messages);

export type Message = Awaited<ReturnType<typeof select>>[number];

async function findMessage(db: Db, id: string): Promise<Message> {
  const [message] = isUuid(id) ? await select(db).where(eq(messages.id, id)) : [];
  if (!message) throw new HttpError('message_not_found');
  return message;
}

const located = { id: messages.id, roomId: messages.roomId, authorId: messages.authorId };
type Located = Pick<Message, 'id' | 'roomId' | 'authorId'>;

/**
 * Finds a message and checks the role in its room. No access looks like no message, also in the
 * time it takes, so the content is not loaded yet.
 */
async function authorizeMessage(
  { core, db }: Databases,
  actor: Actor,
  id: string,
  minimum: Role,
): Promise<{ message: Located; room: RoomAccess }> {
  if (!isUuid(id)) throw new HttpError('message_not_found');
  const [message] = await db.select(located).from(messages).where(eq(messages.id, id));
  const room = await authorizeThing(core, actor, message?.roomId, minimum, 'message_not_found');
  if (!message) throw new HttpError('message_not_found');
  return { message, room };
}

/** Those of `userIds` who can read the room, with the time they got a direct role in it. */
async function findReaders(
  core: Db,
  roomId: string,
  userIds: string[],
): Promise<Map<string, Date | null>> {
  const found = await usersWithAccess(core, roomId, userIds);
  return new Map(found.map(({ userId, addedAt }) => [userId, addedAt]));
}

async function addMentions(
  tx: Db,
  message: { id: string; roomId: string; number: number },
  mentioned: Map<string, Date | null>,
): Promise<void> {
  if (!mentioned.size) return;
  // Sorted, so that two messages that mention the same people cannot deadlock.
  const users = [...mentioned].sort(([a], [b]) => (a < b ? -1 : 1));
  await tx.insert(mentions).values(users.map(([userId]) => ({ messageId: message.id, userId })));
  for (const [userId, addedAt] of users) {
    await follow(tx, message.roomId, userId, addedAt, message.number - 1);
  }
}

/** The message that an earlier request with the same `clientId` has created. */
async function findSent(
  db: Db,
  roomId: string,
  authorId: string | null,
  clientId: string | undefined,
): Promise<Message | undefined> {
  if (clientId === undefined) return undefined;
  const [message] = await select(db).where(
    and(
      eq(messages.roomId, roomId),
      eq(sql`coalesce(${messages.authorId}, '')`, authorId ?? ''),
      eq(messages.clientId, clientId),
    ),
  );
  return message;
}

export async function sendMessage(
  { core, db }: Databases,
  actor: Actor,
  roomId: string,
  input: MessageInput,
): Promise<{ message: Message; created: boolean }> {
  if (input.metadata) assertMetadataSize(input.metadata);
  const { spaceId } = await authorize(core, actor, roomId, 'member');
  if (actor.kind === 'user' && input.authorId !== undefined) {
    throw new HttpError('author_not_allowed');
  }
  const authorId = actor.kind === 'user' ? actor.userId : (input.authorId ?? null);
  // Before the other checks: the first request passed them, and people may have left since.
  const sent = await findSent(db, roomId, authorId, input.clientId);
  if (sent) return { message: sent, created: false };
  if (actor.kind === 'server' && authorId !== null) await getUser(core, authorId);
  const mentioned = await findReaders(core, roomId, input.mentions);
  if (mentioned.size < input.mentions.length) throw new HttpError('mention_without_access');

  return db.transaction(async (tx) => {
    const last = await lockRoom(tx, roomId);
    // Again under the lock, for requests sent at the same time.
    const existing = await findSent(tx, roomId, authorId, input.clientId);
    if (existing) return { message: existing, created: false };
    const { clientId = null, text, metadata = null, attachments } = input;
    const id = uuidv7();
    const number = await takeNumber(tx, { id, roomId, spaceId }, last);
    await tx.insert(messages).values({
      ...{ id, roomId, number, changeNumber: number, authorId, clientId },
      ...{ text, metadata, attachments },
    });
    await addMentions(tx, { id, roomId, number }, mentioned);
    if (authorId !== null) await followAsAuthor(tx, roomId, authorId, number);
    return { message: await findMessage(tx, id), created: true };
  });
}

export async function getMessage(dbs: Databases, actor: Actor, id: string): Promise<Message> {
  await authorizeMessage(dbs, actor, id, 'viewer');
  return findMessage(dbs.db, id);
}

const size = sql`${jsonSize(messages)} + coalesce((
  select sum(octet_length(to_json(${mentions.userId})::text)) from ${mentions}
  where ${mentions.messageId} = ${messages.id}
), 0)`;

/** Loads the first messages of a query for IDs and ranks, as many as a page can have. */
async function loadMessages(
  db: Database,
  candidates: SQL,
  limit: number,
): Promise<{ items: Message[]; more: boolean }> {
  const chosen = fitting(messages, candidates, size, limit);
  const rows = await db
    .select({ ...fields, more: chosen.more })
    .from(messages)
    .innerJoin(chosen.query, eq(chosen.id, messages.id))
    .orderBy(chosen.rank);
  return { items: rows.map(({ more, ...message }) => message), more: rows.at(-1)?.more ?? false };
}

/** The first messages by ID, as many as a page can have. Those that do not exist are left out. */
export function loadById(db: Database, ids: string[]) {
  const candidates = sql`select * from unnest(${sql.param(ids)}::uuid[]) with ordinality`;
  return loadMessages(db, candidates, ids.length);
}

/**
 * Those of the messages that exist and are accessible, in the order of `ids`. A deleted one is
 * among them without its content, as in the history. When they are too large together for a page,
 * the rest is loaded only after `waitForTurn`.
 */
export async function getMessages(
  { core, db }: Databases,
  actor: Actor,
  ids: string[],
  waitForTurn: () => Promise<void>,
): Promise<Message[]> {
  const readable = await findReadable(core, actor, ids, (known) =>
    db
      .select({ id: messages.id, roomId: messages.roomId })
      .from(messages)
      .where(inArray(messages.id, known)),
  );
  if (!readable.length) return [];
  const { items, more } = await loadById(db, readable);
  if (!more) return items;
  await waitForTurn();
  const rest = readable.slice(readable.indexOf(items.at(-1)?.id as string) + 1);
  const found = await select(db).where(inArray(messages.id, rest));
  return [...items, ...rest.flatMap((id) => found.filter((message) => message.id === id))];
}

/**
 * Changes a message under the lock of its room and gives it the next number. `change` gets the
 * current message and returns the new values, or null to change nothing.
 */
async function changeMessage(
  db: Database,
  room: RoomAccess,
  id: string,
  change: (tx: Db, message: Message) => Promise<Partial<typeof messages.$inferInsert> | null>,
): Promise<Message> {
  try {
    return await db.transaction(async (tx) => {
      const last = await lockRoom(tx, room.id);
      const current = await findMessage(tx, id);
      const values = await change(tx, current);
      if (!values) return current;
      const changeNumber = await takeNumber(
        tx,
        { id, roomId: room.id, spaceId: room.spaceId },
        last,
      );
      await tx
        .update(messages)
        .set({ ...values, changeNumber })
        .where(eq(messages.id, id));
      return findMessage(tx, id);
    });
  } catch (error) {
    throw hideRoom(error, 'message_not_found');
  }
}

export async function editMessage(
  dbs: Databases,
  actor: Actor,
  id: string,
  patch: MessagePatch,
): Promise<Message> {
  if (patch.metadata) assertMetadataSize(patch.metadata);
  const { message, room } = await authorizeMessage(dbs, actor, id, 'viewer');
  if (actor.kind === 'user') {
    if (message.authorId !== actor.userId) throw new HttpError('not_message_author');
    if (room.role === 'viewer') throw new CoreError('insufficient_role');
  }
  const readers = await findReaders(dbs.core, room.id, patch.mentions ?? []);

  return changeMessage(dbs.db, room, id, async (tx, current) => {
    if (current.deletedAt) throw new HttpError('message_deleted');
    const {
      text = current.text,
      metadata = current.metadata,
      attachments = current.attachments,
    } = patch;
    if (!text && !metadata && !attachments.length) throw new HttpError('empty_message');
    if (patch.mentions) {
      // Someone who was mentioned before may have lost access since, and stays.
      const kept = patch.mentions.filter((userId) => current.mentions.includes(userId));
      const added = new Map(readers);
      for (const userId of kept) added.delete(userId);
      if (kept.length + added.size < patch.mentions.length) {
        throw new HttpError('mention_without_access');
      }
      await tx.delete(mentions).where(eq(mentions.messageId, id));
      if (kept.length) {
        await tx.insert(mentions).values(kept.map((userId) => ({ messageId: id, userId })));
      }
      await addMentions(tx, current, added);
    }
    return { text, metadata, attachments, editedAt: sql`${now}` as never };
  });
}

/** Erases the content for good. The empty message stays, so that clients notice the deletion. */
export async function deleteMessage(dbs: Databases, actor: Actor, id: string): Promise<void> {
  const { message, room } = await authorizeMessage(dbs, actor, id, 'viewer');
  if (actor.kind === 'user' && room.role !== 'admin') {
    if (message.authorId !== actor.userId) throw new HttpError('not_message_author');
    if (room.role === 'viewer') throw new CoreError('insufficient_role');
  }
  await changeMessage(dbs.db, room, id, async (tx, current) => {
    if (current.deletedAt) {
      // Usually there is nothing left, see `fields`.
      await tx
        .update(messages)
        .set({ attachments: [] })
        .where(and(eq(messages.id, id), sql`${messages.attachments} <> '[]'::jsonb`));
      return null;
    }
    await tx.delete(mentions).where(eq(mentions.messageId, id));
    return { text: '', metadata: null, attachments: [], deletedAt: sql`${now}` as never };
  });
}

/** Opens the thread of a message, or returns the one it has. */
export async function openThread(
  dbs: Databases,
  actor: Actor,
  id: string,
  name: string,
): Promise<{ room: Room; created: boolean }> {
  const { room } = await authorizeMessage(dbs, actor, id, 'member');
  let created: Room | undefined;
  // The room is created while the message is locked, so two people cannot open two threads.
  const { threadId } = await changeMessage(dbs.db, room, id, async (tx, current) => {
    if (current.threadId) return null;
    if (current.deletedAt) throw new HttpError('message_deleted');
    created = await createChild(dbs.core, actor, current.roomId, { name, type: 'thread' });
    // Someone may delete the thread before its ID is stored. This waits for that cleanup or stops it.
    await lockRoom(tx, created.id);
    return { threadId: created.id };
  });
  if (created) return { room: created, created: true };
  return { room: await getRoom(dbs.core, actor, threadId as string), created: false };
}

export interface MessageQuery {
  limit: number;
  /** Continues with older messages. */
  cursor?: number | undefined;
  /** Returns changes instead of the history. */
  changedAfter?: number | undefined;
}

export async function listMessages(
  { core, db }: Databases,
  actor: Actor,
  roomId: string,
  { limit, cursor, changedAfter }: MessageQuery,
): Promise<Page<Message> & { lastNumber: number }> {
  await authorize(core, actor, roomId, 'viewer');
  // Read before the messages: every change up to this number is then in the result.
  const lastNumber = await lastNumberOf(db, roomId);
  const [filter, order] =
    changedAfter === undefined
      ? [cursor === undefined ? undefined : lt(messages.number, cursor), desc(messages.number)]
      : [gt(messages.changeNumber, changedAfter), asc(messages.changeNumber)];
  const { items, more } = await loadMessages(
    db,
    sql`select ${messages.id}, row_number() over (order by ${order}) from ${messages}
      where ${and(eq(messages.roomId, roomId), filter)} order by ${order} limit ${limit + 1}`,
    limit,
  );
  const last = items.at(-1);
  const next = changedAfter === undefined ? last?.number : last?.changeNumber;
  return { items, nextCursor: more ? String(next) : null, lastNumber };
}
