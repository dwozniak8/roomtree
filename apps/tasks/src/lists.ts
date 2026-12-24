import {
  type Actor,
  authorize,
  type Database,
  fitting,
  jsonSize,
  type Page,
  readableRooms,
} from '@roomtree/core';
import { findReadable, HttpError, normalizeAttachment } from '@roomtree/service-kit';
import { and, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { validate as isUuid } from 'uuid';
import { attachments, tasks } from './schema.js';
import { type Databases, fields, type Reference, selectTasks, type Task } from './tasks.js';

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
  return readPage(db, [room.id], actor, query);
}

/**
 * Tasks from all rooms that the person can read now. Core is asked first, and tasks are looked for
 * only in the rooms it names: the time of an answer must not tell what is in the others.
 */
export async function listTasks(
  { core, db }: Databases,
  actor: User,
  query: TaskQuery,
): Promise<Page<Task>> {
  return readPage(db, await readableRooms(core, actor), actor, query);
}

/**
 * Those of the tasks that exist and are accessible, in the order of `ids`. When they are too large
 * together for a page, the rest is loaded only after `waitForTurn`.
 */
export async function getTasks(
  { core, db }: Databases,
  actor: Actor,
  ids: string[],
  waitForTurn: () => Promise<void>,
): Promise<Task[]> {
  const readable = await findReadable(core, actor, ids, (known) =>
    db.select({ id: tasks.id, roomId: tasks.roomId }).from(tasks).where(inArray(tasks.id, known)),
  );
  if (!readable.length) return [];
  const { items, more } = await loadTasks(db, inOrder(readable), readable.length);
  if (!more) return items;
  await waitForTurn();
  const rest = readable.slice(readable.indexOf(items.at(-1)?.id as string) + 1);
  const loaded = new Map(
    (await selectTasks(db).where(inArray(tasks.id, rest))).map((task) => [task.id, task]),
  );
  return [...items, ...rest.flatMap((id) => loaded.get(id) ?? [])];
}

const inOrder = (ids: string[]) => sql`select * from unnest(${uuids(ids)}) with ordinality`;

const size = sql`${jsonSize(tasks)} + coalesce((
  select sum(${jsonSize(attachments)}) from ${attachments} where ${attachments.taskId} = ${tasks.id}
), 0)`;

/** Loads the first tasks of a query for IDs and ranks, as many as a page can have. */
async function loadTasks(
  db: Database,
  candidates: SQL,
  limit: number,
): Promise<{ items: Task[]; more: boolean }> {
  const chosen = fitting(tasks, candidates, size, limit);
  const rows = await db
    .select({ ...fields, more: chosen.more })
    .from(tasks)
    .innerJoin(chosen.query, eq(chosen.id, tasks.id))
    .orderBy(chosen.rank);
  return { items: rows.map(({ more, ...task }) => task), more: rows.at(-1)?.more ?? false };
}

function filterOf(actor: Actor, { state, assigneeId, cursor }: TaskQuery): SQL | undefined {
  if (assigneeId === 'me' && actor.kind === 'server') {
    throw refuse('assigneeId', '`me` is the owner of a user token, and the server key has none');
  }
  const assignee = assigneeId === 'me' && actor.kind === 'user' ? actor.userId : assigneeId;
  return and(
    state && eq(tasks.state, state),
    assignee === undefined ? undefined : eq(tasks.assigneeId, assignee),
    cursor === undefined ? undefined : isByTime(state) ? afterTime(cursor) : afterId(cursor),
  );
}

const isByTime = (state: TaskQuery['state']) => state === 'done';

/**
 * One page in an order that nothing on it can leave: the ID of a task never changes, and a finished
 * task keeps its time. What is created or finished meanwhile is above the pages that are left.
 */
async function readPage(
  db: Database,
  rooms: string[],
  actor: Actor,
  query: TaskQuery,
): Promise<Page<Task>> {
  const { limit, state, attachment } = query;
  const filter = filterOf(actor, query);
  const order = isByTime(state)
    ? sql`${tasks.doneAt} desc, ${tasks.id} desc`
    : sql`${tasks.id} desc`;
  const matching = attachment
    ? withOneOf(attachment.map(normalizeAttachment), rooms, filter)
    : newestOfEach(rooms, filter, order, limit + 1);
  const { items, more } = await loadTasks(
    db,
    sql`select ${tasks.id}, row_number() over (order by ${order})
      from (${matching}) as tasks order by ${order} limit ${limit + 1}`,
    limit,
  );
  const last = items.at(-1);
  if (!more || !last) return { items, nextCursor: null };
  return { items, nextCursor: isByTime(state) ? `${last.doneAt?.getTime()}_${last.id}` : last.id };
}

// One parameter, however many there are.
const uuids = (ids: string[]) => sql`${sql.param(ids)}::uuid[]`;

/**
 * The first tasks of every room, of which the page has the first of all. Reading each room alone
 * keeps PostgreSQL from going through the tasks of all rooms in order and dropping the hidden ones.
 */
const newestOfEach = (rooms: string[], filter: SQL | undefined, order: SQL, count: number): SQL =>
  sql`select found.* from unnest(${uuids(rooms)}) as readable(id) cross join lateral (
    select ${tasks.id}, ${tasks.doneAt} from ${tasks}
    where ${and(sql`${tasks.roomId} = readable.id`, filter)}
    order by ${order} limit ${count}
  ) as found`;

/**
 * The tasks of the rooms to which at least one of the things is attached. `offset 0` makes
 * PostgreSQL look up one thing and one task after another. It could otherwise go through all
 * attachments or tasks, also of hidden rooms.
 */
function withOneOf(things: Reference[], rooms: string[], filter: SQL | undefined): SQL {
  const types = sql.param(things.map(({ type }) => type));
  const ids = sql.param(things.map(({ id }) => id));
  return sql`select matching.* from (
    select distinct found.task_id
    from unnest(${types}::text[], ${ids}::text[]) as thing(type, id) cross join lateral (
      select ${attachments.taskId} from ${attachments}
      where ${attachments.type} = thing.type and ${attachments.id} = thing.id
        and ${attachments.roomId} = any(${uuids(rooms)})
      offset 0
    ) as found
  ) as attached cross join lateral (
    select ${tasks.id}, ${tasks.doneAt} from ${tasks}
    where ${and(sql`${tasks.id} = attached.task_id`, filter)}
    offset 0
  ) as matching`;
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
