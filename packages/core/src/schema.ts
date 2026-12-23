import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';

// The single source of truth for tables. After a change, run `pnpm db:generate`.
// Drizzle does not describe SQL functions: `effective_role` lives in its own migration.

export type Metadata = Record<string, unknown>;

export const now = sql`clock_timestamp()`;
const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

export const roomType = pgEnum('room_type', ['space', 'room', 'thread']);
// Declared from weakest to strongest: max(role) relies on this order.

export const roomRole = pgEnum('room_role', ['viewer', 'member', 'admin']);

export const users = pgTable('users', {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text(),
  avatarUrl: text('avatar_url'),
  profileUpdatedAt: timestamptz('profile_updated_at').notNull(),
  disabledAt: timestamptz('disabled_at'),
  deletedAt: timestamptz('deleted_at'),
});

export const rooms = pgTable(
  'rooms',
  {
    id: uuid().primaryKey(),
    parentId: uuid('parent_id').references((): AnyPgColumn => rooms.id),
    spaceId: uuid('space_id')
      .notNull()
      .references((): AnyPgColumn => rooms.id),
    path: uuid().array().notNull(),
    accessRootId: uuid('access_root_id')
      .notNull()
      .references((): AnyPgColumn => rooms.id),
    type: roomType().notNull(),
    name: text().notNull(),
    isPrivate: boolean('is_private').notNull().default(false),
    externalId: text('external_id').unique(),
    metadata: jsonb().$type<Metadata>().notNull().default({}),
    createdBy: text('created_by'),
    createdAt: timestamptz('created_at').notNull().default(now),
    updatedAt: timestamptz('updated_at').notNull().default(now),
  },
  (t) => [
    check('rooms_only_space_is_root', sql`(${t.type} = 'space') = (${t.parentId} is null)`),
    check('rooms_space_is_public', sql`${t.type} <> 'space' or not ${t.isPrivate}`),
    index('rooms_parent').on(t.parentId, t.id),
    index('rooms_space').on(t.spaceId),
    index('rooms_access_root').on(t.accessRootId),
    index('rooms_path').using('gin', t.path),
  ],
);

export const memberships = pgTable(
  'memberships',
  {
    roomId: uuid('room_id')
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    // Null after removal: updatedAt then stops older tokens from restoring access.
    role: roomRole(),
    updatedAt: timestamptz('updated_at').notNull(),
    // When the person last went from having no role here to having one.
    addedAt: timestamptz('added_at').notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.userId] }), index('memberships_user').on(t.userId)],
);

export const deletedRooms = pgTable(
  'deleted_rooms',
  {
    id: uuid().primaryKey(),
    externalId: text('external_id'),
    deletedAt: timestamptz('deleted_at').notNull(),
  },
  (t) => [index('deleted_rooms_external').on(t.externalId)],
);

export const events = pgTable('events', {
  id: bigint({ mode: 'bigint' }).primaryKey().generatedAlwaysAsIdentity(),
  type: text().notNull(),
  payload: jsonb().notNull(),
  createdAt: timestamptz('created_at').notNull().default(now),
});

export const eventCursors = pgTable('event_cursors', {
  service: text().primaryKey(),
  lastEventId: bigint('last_event_id', { mode: 'bigint' }).notNull(),
});

export const services = pgTable('services', {
  name: text().primaryKey(),
  publicUrl: text('public_url').notNull(),
  version: text().notNull(),
  lastSeenAt: timestamptz('last_seen_at').notNull(),
});
