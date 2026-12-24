import { sql } from 'drizzle-orm';
import {
  index,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

// After a change, run `pnpm --filter @roomtree/tasks db:generate`.
// Rooms and users live in the core database, so their IDs have no foreign keys here.

export const now = sql`clock_timestamp()`;
const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

export const taskState = pgEnum('task_state', ['todo', 'done']);

export const tasks = pgTable(
  'tasks',
  {
    id: uuid().primaryKey(),
    /** Never changes. */
    roomId: uuid('room_id').notNull(),
    title: text().notNull(),
    description: text(),
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    state: taskState().notNull().default('todo'),
    assigneeId: text('assignee_id'),
    /** Null for the server key, like the other people below. */
    authorId: text('author_id'),
    clientId: text('client_id'),
    createdAt: timestamptz('created_at').notNull().default(now),
    updatedAt: timestamptz('updated_at').notNull().default(now),
    /** In milliseconds, so that a cursor made from the JavaScript date is exact. */
    doneAt: timestamp('done_at', { withTimezone: true, precision: 3 }),
    doneBy: text('done_by'),
  },
  (t) => [
    // Each starts with a room or includes it, so that a list never touches tasks of other rooms.
    index('tasks_room').on(t.roomId, t.id),
    index('tasks_room_todo').on(t.roomId, t.id).where(sql`${t.state} = 'todo'`),
    index('tasks_room_done').on(t.roomId, t.doneAt, t.id).where(sql`${t.state} = 'done'`),
    index('tasks_assignee').on(t.assigneeId, t.roomId, t.id),
    // User IDs are never empty.
    uniqueIndex('tasks_client').on(t.roomId, sql`coalesce(${t.authorId}, '')`, t.clientId),
  ],
);

/** References to things in other services. They give no access. */
export const attachments = pgTable(
  'attachments',
  {
    taskId: uuid('task_id')
      .notNull()
      .references(() => tasks.id, { onDelete: 'cascade' }),
    /** The room of the task, so that a search by thing never touches tasks of other rooms. */
    roomId: uuid('room_id').notNull(),
    type: text().notNull(),
    /** A UUID is in lower case, so that the same thing is not attached twice. */
    id: text().notNull(),
    addedBy: text('added_by'),
    addedAt: timestamptz('added_at').notNull().default(now),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.type, t.id] }),
    index('attachments_thing').on(t.type, t.id, t.roomId, t.taskId),
  ],
);
