import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// After a change, run `pnpm --filter @roomtree/chat db:generate`.
// Rooms and users live in the core database, so their IDs have no foreign keys here.

export const now = sql`clock_timestamp()`;
const timestamptz = (name: string) => timestamp(name, { withTimezone: true });
// A room would need millions of changes per second for centuries to leave the safe integers.
const counter = (name: string) => bigint(name, { mode: 'number' });

/** One counter per room. Its row is locked by every change of a message in the room. */
export const roomState = pgTable('room_state', {
  roomId: uuid('room_id').primaryKey(),
  lastNumber: counter('last_number').notNull().default(0),
  /** Set when core has deleted the room. It stops writes that were already on their way. */
  deletedAt: timestamptz('deleted_at'),
});

export const messages = pgTable(
  'messages',
  {
    id: uuid().primaryKey(),
    roomId: uuid('room_id')
      .notNull()
      .references(() => roomState.roomId),
    number: counter('number').notNull(),
    changeNumber: counter('change_number').notNull(),
    /** Null for a system message. */
    authorId: text('author_id'),
    clientId: text('client_id'),
    text: text().notNull(),
    metadata: jsonb().$type<Record<string, unknown>>(),
    /** References to things in other services, in the order given. */
    attachments: jsonb().$type<{ type: string; id: string }[]>().notNull().default([]),
    threadId: uuid('thread_id'),
    createdAt: timestamptz('created_at').notNull().default(now),
    editedAt: timestamptz('edited_at'),
    deletedAt: timestamptz('deleted_at'),
  },
  (t) => [
    uniqueIndex('messages_number').on(t.roomId, t.number),
    uniqueIndex('messages_change').on(t.roomId, t.changeNumber),
    index('messages_created').on(t.roomId, t.createdAt, t.number),
    // System messages have no author, and user IDs are never empty.
    uniqueIndex('messages_client').on(t.roomId, sql`coalesce(${t.authorId}, '')`, t.clientId),
    index('messages_thread').on(t.threadId),
  ],
);

export const mentions = pgTable(
  'mentions',
  {
    messageId: uuid('message_id')
      .notNull()
      .references(() => messages.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.messageId, t.userId] }), index('mentions_user').on(t.userId)],
);

export const roomUsers = pgTable(
  'room_users',
  {
    roomId: uuid('room_id').notNull(),
    userId: text('user_id').notNull(),
    /** The person's own choice. Null means none: then a direct role in the room decides. */
    following: boolean(),
    /** Null until the person reads something. */
    readNumber: counter('read_number'),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.userId] }), index('room_users_user').on(t.userId)],
);
