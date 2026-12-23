import {
  type Actor,
  assertMetadataSize,
  authorize,
  CoreError,
  createChild,
  type Database,
  type Db,
  getRoom,
  getUser,
  type Page,
  type Role,
  type Room,
  type RoomAccess,
  usersWithAccess,
} from '@roomtree/core';
import { HttpError } from '@roomtree/service-kit';
import { and, asc, desc, eq, gt, lt, type SQL, sql } from 'drizzle-orm';
import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import { follow, followAsAuthor } from './following.js';
import { lockRoom, takeNumber } from './numbers.js';
import { mentions, messages, now, roomState } from './schema.js';

export interface Databases {
  core: Database;
  db: Database;
}

type Metadata = Record<string, unknown>;

export interface MessageInput {
  text: string;
  mentions: string[];
  metadata?: Metadata | null | undefined;
  clientId?: string | undefined;
  /** For the server only. */
  authorId?: string | undefined;
}

export interface MessagePatch {
  text?: string | undefined;
  mentions?: string[] | undefined;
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

/** Loads a message and checks the role in its room. No access looks like no message. */
async function authorizeMessage(
  { core, db }: Databases,
  actor: Actor,
  id: string,
  minimum: Role,
): Promise<{ message: Message; room: RoomAccess }> {
  const message = await findMessage(db, id);
  try {
    return { message, room: await authorize(core, actor, message.roomId, minimum) };
  } catch (error) {
    throw hideRoom(error);
  }
}

/** The caller asked for a message, so a room that is missing or hidden must not be mentioned. */
function hideRoom(error: unknown): unknown {
  return error instanceof CoreError && error.code === 'room_not_found'
    ? new HttpError('message_not_found')
    : error;
}

/** Who of `userIds` has a direct role in the room, given that all of them can read it. */
async function checkMentions(
  core: Db,
  roomId: string,
  userIds: string[],
): Promise<Map<string, boolean>> {
  const found = await usersWithAccess(core, roomId, userIds);
  if (found.length < new Set(userIds).size) throw new HttpError('mention_without_access');
  return new Map(found.map(({ userId, addedAt }) => [userId, addedAt !== null]));
}

async function addMentions(
  tx: Db,
  message: { id: string; roomId: string; number: number },
  mentioned: Map<string, boolean>,
): Promise<void> {
  if (!mentioned.size) return;
  // Sorted, so that two messages that mention the same people cannot deadlock.
  const users = [...mentioned].sort(([a], [b]) => (a < b ? -1 : 1));
  await tx.insert(mentions).values(users.map(([userId]) => ({ messageId: message.id, userId })));
  for (const [userId, isDirect] of users) {
    await follow(tx, message.roomId, userId, isDirect, message.number - 1);
  }
}

export async function sendMessage(
  { core, db }: Databases,
  actor: Actor,
  roomId: string,
  input: MessageInput,
): Promise<{ message: Message; created: boolean }> {
  if (input.metadata) assertMetadataSize(input.metadata);
  await authorize(core, actor, roomId, 'member');
  if (actor.kind === 'user' && input.authorId !== undefined) {
    throw new HttpError('author_not_allowed');
  }
  const authorId = actor.kind === 'user' ? actor.userId : (input.authorId ?? null);
  if (actor.kind === 'server' && authorId !== null) await getUser(core, authorId);
  const mentioned = await checkMentions(core, roomId, input.mentions);

  return db.transaction(async (tx) => {
    const last = await lockRoom(tx, roomId);
    const { clientId = null, text, metadata = null } = input;
    if (clientId !== null) {
      const [existing] = await select(tx).where(
        and(
          eq(messages.roomId, roomId),
          eq(sql`coalesce(${messages.authorId}, '')`, authorId ?? ''),
          eq(messages.clientId, clientId),
        ),
      );
      if (existing) return { message: existing, created: false };
    }
    const id = uuidv7();
    const number = await takeNumber(tx, roomId, last);
    await tx
      .insert(messages)
      .values({ id, roomId, number, changeNumber: number, authorId, clientId, text, metadata });
    await addMentions(tx, { id, roomId, number }, mentioned);
    if (authorId !== null) await followAsAuthor(tx, roomId, authorId, number);
    return { message: await findMessage(tx, id), created: true };
  });
}

export async function getMessage(dbs: Databases, actor: Actor, id: string): Promise<Message> {
  return (await authorizeMessage(dbs, actor, id, 'viewer')).message;
}

/**
 * Changes a message under the lock of its room and gives it the next number. `change` gets the
 * current message and returns the new values, or null to change nothing.
 */
async function changeMessage(
  db: Database,
  { id, roomId }: Message,
  change: (tx: Db, message: Message) => Promise<Partial<typeof messages.$inferInsert> | null>,
): Promise<Message> {
  try {
    return await db.transaction(async (tx) => {
      const last = await lockRoom(tx, roomId);
      const current = await findMessage(tx, id);
      const values = await change(tx, current);
      if (!values) return current;
      const changeNumber = await takeNumber(tx, roomId, last);
      await tx
        .update(messages)
        .set({ ...values, changeNumber })
        .where(eq(messages.id, id));
      return findMessage(tx, id);
    });
  } catch (error) {
    throw hideRoom(error);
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
  // Someone who was mentioned before may have lost access since.
  const isNew = (userId: string) => !message.mentions.includes(userId);
  const added = await checkMentions(dbs.core, room.id, patch.mentions?.filter(isNew) ?? []);

  return changeMessage(dbs.db, message, async (tx, current) => {
    if (current.deletedAt) throw new HttpError('message_deleted');
    const { text = current.text, metadata = current.metadata } = patch;
    if (!text && !metadata) throw new HttpError('empty_message');
    if (patch.mentions) {
      await tx.delete(mentions).where(eq(mentions.messageId, id));
      const kept = patch.mentions.filter((userId) => !added.has(userId));
      if (kept.length) {
        await tx.insert(mentions).values(kept.map((userId) => ({ messageId: id, userId })));
      }
      await addMentions(tx, current, added);
    }
    return { text, metadata, editedAt: sql`${now}` as never };
  });
}

/** Erases the content for good. The empty message stays, so that clients notice the deletion. */
export async function deleteMessage(dbs: Databases, actor: Actor, id: string): Promise<void> {
  const { message, room } = await authorizeMessage(dbs, actor, id, 'viewer');
  if (actor.kind === 'user' && room.role !== 'admin') {
    if (message.authorId !== actor.userId) throw new HttpError('not_message_author');
    if (room.role === 'viewer') throw new CoreError('insufficient_role');
  }
  await changeMessage(dbs.db, message, async (tx, current) => {
    if (current.deletedAt) return null;
    await tx.delete(mentions).where(eq(mentions.messageId, id));
    return { text: '', metadata: null, deletedAt: sql`${now}` as never };
  });
}

/** Opens the thread of a message, or returns the one it has. */
export async function openThread(
  dbs: Databases,
  actor: Actor,
  id: string,
  name: string,
): Promise<{ room: Room; created: boolean }> {
  const { message } = await authorizeMessage(dbs, actor, id, 'member');
  let created: Room | undefined;
  // The room is created while the message is locked, so two people cannot open two threads.
  const { threadId } = await changeMessage(dbs.db, message, async (_tx, current) => {
    if (current.threadId) return null;
    if (current.deletedAt) throw new HttpError('message_deleted');
    created = await createChild(dbs.core, actor, current.roomId, { name, type: 'thread' });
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
  const [state] = await db
    .select({ lastNumber: roomState.lastNumber })
    .from(roomState)
    .where(eq(roomState.roomId, roomId));
  const page = (condition: SQL | undefined, order: SQL) =>
    select(db)
      .where(and(eq(messages.roomId, roomId), condition))
      .orderBy(order)
      .limit(limit + 1);
  const rows =
    changedAfter === undefined
      ? await page(cursor ? lt(messages.number, cursor) : undefined, desc(messages.number))
      : await page(gt(messages.changeNumber, changedAfter), asc(messages.changeNumber));
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const next = changedAfter === undefined ? last?.number : last?.changeNumber;
  return {
    items,
    nextCursor: rows.length > limit ? String(next) : null,
    lastNumber: state?.lastNumber ?? 0,
  };
}
