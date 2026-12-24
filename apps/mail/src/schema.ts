import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// After a change, run `pnpm --filter @roomtree/mail db:generate`.
// Rooms and users live in the core database, so their IDs have no foreign keys here.

export const now = sql`clock_timestamp()`;
const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

/** Mailboxes on the mail server that a person or a room can use. The mail itself stays there. */
export const mailboxes = pgTable(
  'mailboxes',
  {
    id: uuid().primaryKey(),
    spaceId: uuid('space_id').notNull(),
    /** The only person who can open it. Null for the mailbox of a room. */
    userId: text('user_id'),
    /** Everyone who can read this room can open it. Null for the mailbox of a person. */
    roomId: uuid('room_id'),
    address: text().notNull(),
    name: text(),
    username: text().notNull(),
    /** Encrypted, see `secrets.ts`. */
    password: text().notNull(),
    createdAt: timestamptz('created_at').notNull().default(now),
    updatedAt: timestamptz('updated_at').notNull().default(now),
  },
  (t) => [
    uniqueIndex('mailboxes_address').on(sql`lower(${t.address})`),
    index('mailboxes_user').on(t.userId, t.id).where(sql`${t.userId} is not null`),
    index('mailboxes_room').on(t.roomId, t.id).where(sql`${t.roomId} is not null`),
    index('mailboxes_space').on(t.spaceId, t.id),
    check('mailboxes_owner', sql`num_nonnulls(${t.userId}, ${t.roomId}) = 1`),
  ],
);

/**
 * Messages that were sent, only so that none is sent twice. A row has no recipients, subject or
 * text, and is deleted after 30 days.
 */
export const sends = pgTable(
  'sends',
  {
    mailboxId: uuid('mailbox_id')
      .notNull()
      .references(() => mailboxes.id, { onDelete: 'cascade' }),
    authorId: text('author_id').notNull(),
    clientId: text('client_id').notNull(),
    /** Recognises the same request. Keyed, so that nobody can guess the content from it. */
    fingerprint: text().notNull(),
    messageId: text('message_id').notNull(),
    /**
     * `sending` is saved before the mail server gets the message. When it stays, its replica was
     * lost, and nobody knows whether the message was sent.
     */
    state: text({ enum: ['sending', 'sent', 'unknown'] }).notNull(),
    /** Which recipients were refused, as their places in the request. */
    rejected: integer().array().notNull().default([]),
    /** Null while nobody knows. */
    savedToSent: boolean('saved_to_sent'),
    createdAt: timestamptz('created_at').notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.mailboxId, t.authorId, t.clientId] }),
    index('sends_author').on(t.authorId),
    index('sends_created').on(t.createdAt),
    check('sends_state', sql`${t.state} in ('sending', 'sent', 'unknown')`),
  ],
);
