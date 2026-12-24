import { sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';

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
