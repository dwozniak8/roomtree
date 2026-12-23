import { sql } from 'drizzle-orm';
import { bigint, index, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

// After a change, run `pnpm --filter @roomtree/drive db:generate`.
// Rooms and users live in the core database, so their IDs have no foreign keys here.

export const now = sql`clock_timestamp()`;
const timestamptz = (name: string) => timestamp(name, { withTimezone: true });
// Sizes stay far below the largest safe integer, 9 PB.
const bytes = (name: string) => bigint(name, { mode: 'number' });

/** Everything that is, or may be, in the storage. */
export const objects = pgTable(
  'objects',
  {
    /** Also the key in the storage. */
    id: uuid().primaryKey(),
    /** The cleanup deletes the object after this time. Null while a file uses it. */
    deleteAfter: timestamptz('delete_after'),
  },
  (t) => [index('objects_delete').on(t.deleteAfter).where(sql`${t.deleteAfter} is not null`)],
);

export const files = pgTable(
  'files',
  {
    id: uuid().primaryKey(),
    roomId: uuid('room_id').notNull(),
    spaceId: uuid('space_id').notNull(),
    /** Null for a file of the server key. */
    uploaderId: text('uploader_id'),
    name: text().notNull(),
    /** What the uploader claims. */
    contentType: text('content_type').notNull(),
    size: bytes('size').notNull(),
    /** Hexadecimal. Before the upload, the announced checksum, if there is one. */
    sha256: text(),
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    // The foreign key also keeps the row of an object that is in use.
    objectId: uuid('object_id')
      .unique()
      .references(() => objects.id),
    createdAt: timestamptz('created_at').notNull().default(now),
    updatedAt: timestamptz('updated_at').notNull().default(now),
    /** Null while the file waits for its content. */
    uploadedAt: timestamptz('uploaded_at'),
  },
  (t) => [
    index('files_room').on(t.roomId, t.id),
    index('files_waiting').on(t.createdAt).where(sql`${t.uploadedAt} is null`),
  ],
);

export const roomState = pgTable('room_state', {
  roomId: uuid('room_id').primaryKey(),
  /** Set when core has deleted the room. It stops uploads that were already on their way. */
  deletedAt: timestamptz('deleted_at'),
});

/** The sizes of all files of a space, with those that still wait for their content. */
export const spaceUsage = pgTable('space_usage', {
  spaceId: uuid('space_id').primaryKey(),
  usedBytes: bytes('used_bytes').notNull(),
});
