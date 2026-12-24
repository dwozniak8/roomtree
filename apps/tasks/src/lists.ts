import { type Actor, accessibleRooms, authorize, type Database, type Page } from '@roomtree/core';
import { findReadable, HttpError, normalizeAttachment } from '@roomtree/service-kit';
import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { validate as isUuid } from 'uuid';
import { attachments, tasks } from './schema.js';
import { type Databases, type Reference, selectTasks, type Task } from './tasks.js';

type User = Extract<Actor, { kind: 'user' }>;

export interface TaskQuery {
  limit: number;
  cursor?: string | undefined;
  state?: 'todo' | 'done' | undefined;
  /** `me` is the owner of the token. */
  assigneeId?: string | undefined;
  /** Tasks with at least one of these things. */
  attachment?: Reference[] | undefined;
}

const refuse = (field: string, message: string) =>
  new HttpError('validation_failed', { errors: [{ field, message }] });

export async function listRoomTasks(
  { core, db }: Databases,
  actor: Actor,
  roomId: string,
  query: TaskQuery,
): Promise<Page<Task>> {
  const room = await authorize(core, actor, roomId, 'viewer');
  return readPage(db, and(eq(tasks.roomId, room.id), filterOf(actor, query)), query);
}

/** Tasks from all rooms that the person can read now. */
export async function listTasks(
  { core, db }: Databases,
  actor: User,
  query: TaskQuery,
): Promise<Page<Task>> {
  const filter = and(eq(tasks.spaceId, actor.spaceId), filterOf(actor, query));
  // Core knows who can read a room, and only this database knows which rooms are in question.
  const found = await db.selectDistinct({ roomId: tasks.roomId }).from(tasks).where(filter);
  const readable = await accessibleRooms(
    core,
    actor,
    found.map(({ roomId }) => roomId),
  );
  if (!readable.length) return { items: [], nextCursor: null };
  // One parameter, however many rooms there are.
  const isReadable = sql`${tasks.roomId} = any(${sql.param(readable)}::uuid[])`;
  return readPage(db, and(isReadable, filter), query);
}

/** Those of the tasks that exist and are accessible, in the order of `ids`. */
export async function getTasks(
  { core, db }: Databases,
  actor: Actor,
  ids: string[],
): Promise<Task[]> {
  return findReadable(core, actor, ids, (known) => selectTasks(db).where(inArray(tasks.id, known)));
}

function filterOf(
  actor: Actor,
  { state, assigneeId, attachment, cursor }: TaskQuery,
): SQL | undefined {
  if (assigneeId === 'me' && actor.kind === 'server') {
    throw refuse('assigneeId', '`me` is the owner of a user token, and the server key has none');
  }
  const assignee = assigneeId === 'me' && actor.kind === 'user' ? actor.userId : assigneeId;
  return and(
    state && eq(tasks.state, state),
    assignee === undefined ? undefined : eq(tasks.assigneeId, assignee),
    attachment && hasOneOf(attachment.map(normalizeAttachment)),
    cursor === undefined ? undefined : isByTime(state) ? afterTime(cursor) : afterId(cursor),
  );
}

function hasOneOf(things: Reference[]): SQL {
  const [types, ids] = [things.map(({ type }) => type), things.map(({ id }) => id)];
  return sql`${tasks.id} in (
    select ${attachments.taskId} from ${attachments}
    where (${attachments.type}, ${attachments.id}) in (
      select * from unnest(${sql.param(types)}::text[], ${sql.param(ids)}::text[])
    )
  )`;
}

const isByTime = (state: TaskQuery['state']) => state === 'done';

/**
 * One page in an order that nothing on it can leave: the ID of a task never changes, and a finished
 * task keeps its time. What is created or finished meanwhile is above the pages that are left.
 */
async function readPage(
  db: Database,
  condition: SQL | undefined,
  { limit, state }: TaskQuery,
): Promise<Page<Task>> {
  const rows = await selectTasks(db)
    .where(condition)
    .orderBy(...(isByTime(state) ? [desc(tasks.doneAt), desc(tasks.id)] : [desc(tasks.id)]))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  if (rows.length <= limit || !last) return { items, nextCursor: null };
  return { items, nextCursor: isByTime(state) ? `${last.doneAt?.getTime()}_${last.id}` : last.id };
}

const wrongCursor = () =>
  refuse('cursor', 'Send the nextCursor of the same list, with the same state');

function afterId(cursor: string): SQL {
  if (!isUuid(cursor)) throw wrongCursor();
  return sql`${tasks.id} < ${cursor}`;
}

function afterTime(cursor: string): SQL {
  const [, time, id] = cursor.match(/^(\d{1,14})_(.+)$/) ?? [];
  if (!time || !isUuid(id)) throw wrongCursor();
  const doneAt = new Date(Number(time)).toISOString();
  return sql`(${tasks.doneAt}, ${tasks.id}) < (${doneAt}::timestamptz, ${id}::uuid)`;
}
