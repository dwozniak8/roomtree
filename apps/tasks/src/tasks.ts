import {
  type Actor,
  assertMetadataSize,
  authorize,
  CoreError,
  type Database,
  type Db,
  type Role,
  type RoomAccess,
  usersWithAccess,
} from '@roomtree/core';
import {
  authorizeAgain,
  authorizeThing,
  busy,
  HttpError,
  normalizeAttachment,
} from '@roomtree/service-kit';
import { and, count, eq, or, type SQL, sql } from 'drizzle-orm';
import { validate as isUuid, v7 as uuidv7 } from 'uuid';
import { lock } from './locks.js';
import { attachments, now, tasks } from './schema.js';

export const MAX_ATTACHMENTS = 100;
/** Each new try needs somebody who creates and deletes the same task meanwhile. */
const MAX_TRIES = 5;

export interface Databases {
  core: Database;
  db: Database;
}

export interface Reference {
  type: string;
  id: string;
}

type Metadata = Record<string, unknown>;

export interface TaskInput {
  title: string;
  description?: string | null | undefined;
  assigneeId?: string | null | undefined;
  metadata?: Metadata | undefined;
  attachments: Reference[];
  clientId?: string | undefined;
}

export interface TaskPatch {
  title?: string | undefined;
  description?: string | null | undefined;
  assigneeId?: string | null | undefined;
  metadata?: Metadata | undefined;
  state?: 'todo' | 'done' | undefined;
}

interface Attached extends Reference {
  addedBy: string | null;
  /** As PostgreSQL writes it in JSON. */
  addedAt: string;
}

export const fields = {
  id: tasks.id,
  roomId: tasks.roomId,
  title: tasks.title,
  description: tasks.description,
  metadata: tasks.metadata,
  state: tasks.state,
  assigneeId: tasks.assigneeId,
  authorId: tasks.authorId,
  clientId: tasks.clientId,
  // Drizzle leaves out the names of tables here, and both have an `id`.
  attachments: sql<Attached[]>`coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'type', ${attachments.type}, 'id', ${attachments.id},
        'addedBy', ${attachments.addedBy}, 'addedAt', ${attachments.addedAt}
      ) order by ${attachments.addedAt}, ${attachments.type}, ${attachments.id}
    )
    from ${attachments} where ${attachments.taskId} = ${tasks}.id
  ), '[]'::jsonb)`,
  createdAt: tasks.createdAt,
  updatedAt: tasks.updatedAt,
  doneAt: tasks.doneAt,
  doneBy: tasks.doneBy,
};

export const selectTasks = (db: Db) => db.select(fields).from(tasks);

export type Task = Awaited<ReturnType<typeof selectTasks>>[number];

const personOf = (actor: Actor) => (actor.kind === 'user' ? actor.userId : null);

async function findTask(db: Db, id: string): Promise<Task> {
  const [task] = await selectTasks(db).where(eq(tasks.id, id));
  if (!task) throw new HttpError('task_not_found');
  return task;
}

const located = { id: tasks.id, roomId: tasks.roomId, authorId: tasks.authorId };
type Located = Pick<Task, 'id' | 'roomId' | 'authorId'>;
type Locked = Located & Pick<Task, 'assigneeId'>;

/**
 * Finds a task and checks the role in its room. No access looks like no task, also in the time it
 * takes, so the content is not loaded yet.
 */
async function authorizeTask(
  { core, db }: Databases,
  actor: Actor,
  id: string,
  minimum: Role,
): Promise<{ task: Located; room: RoomAccess }> {
  if (!isUuid(id)) throw new HttpError('task_not_found');
  const [task] = await db.select(located).from(tasks).where(eq(tasks.id, id));
  const room = await authorizeThing(core, actor, task?.roomId, minimum, 'task_not_found');
  if (!task) throw new HttpError('task_not_found');
  return { task, room };
}

/** The answer does not say whether the person exists. Take the lock of the person first. */
async function assertAssignable(core: Db, roomId: string, userId: string): Promise<void> {
  const [person] = await usersWithAccess(core, roomId, [userId]);
  if (!person || person.role === 'viewer') throw new HttpError('invalid_assignee');
}

const tooMany = () =>
  new HttpError('too_many_attachments', {
    errors: [{ field: 'attachments', message: `At most ${MAX_ATTACHMENTS} attachments` }],
  });

export async function createTask(
  { core, db }: Databases,
  actor: Actor,
  roomId: string,
  input: TaskInput,
): Promise<{ task: Task; created: boolean }> {
  const { title, description = null, assigneeId = null, metadata = {}, clientId = null } = input;
  assertMetadataSize(metadata);
  if (input.attachments.length > MAX_ATTACHMENTS) throw tooMany();
  const room = await authorize(core, actor, roomId, 'member');
  const authorId = personOf(actor);
  /** The task that an earlier request with the same `clientId` has created. */
  const findCreated = async (tx: Db) => {
    if (clientId === null) return undefined;
    const [task] = await selectTasks(tx).where(
      and(
        eq(tasks.roomId, room.id),
        eq(sql`coalesce(${tasks.authorId}, '')`, authorId ?? ''),
        eq(tasks.clientId, clientId),
      ),
    );
    return task;
  };
  // Before the other checks: the first request passed them, and people may have left since.
  const existing = await findCreated(db);
  if (existing) return { task: existing, created: false };

  return db.transaction(async (tx) => {
    await lock(tx, 'room', room.id, 'share');
    if (assigneeId !== null) await lock(tx, 'person', assigneeId, 'share');
    // Again, because the room or the role may have been lost before the lock.
    await authorizeAgain(core, actor, room.id, 'member');
    if (assigneeId !== null) await assertAssignable(core, room.id, assigneeId);
    const id = uuidv7();
    const insert = () =>
      tx
        .insert(tasks)
        .values({
          ...{ id, roomId: room.id, authorId, clientId },
          ...{ title, description, assigneeId, metadata },
        })
        .onConflictDoNothing();
    // Waits for a request with the same `clientId` that is not finished.
    for (let tries = 1; !(await insert()).rowCount; tries += 1) {
      const task = await findCreated(tx);
      if (task) return { task, created: false };
      // It was deleted between the two statements, so its `clientId` is free again.
      if (tries === MAX_TRIES) throw busy();
    }
    if (input.attachments.length) {
      await tx.insert(attachments).values(
        input.attachments.map((reference) => ({
          ...normalizeAttachment(reference),
          ...{ taskId: id, roomId: room.id },
          addedBy: authorId,
        })),
      );
    }
    return { task: await findTask(tx, id), created: true };
  });
}

export async function getTask(dbs: Databases, actor: Actor, id: string): Promise<Task> {
  const { task } = await authorizeTask(dbs, actor, id, 'viewer');
  return findTask(dbs.db, task.id);
}

/**
 * Changes a task while its row is locked, so that changes to it follow one another. The role is
 * checked before and after the wait for the lock, because the person may have lost it meanwhile.
 */
async function changeLocked<T>(
  { core, db }: Databases,
  actor: Actor,
  id: string,
  change: (tx: Db, task: Locked, room: RoomAccess) => Promise<T>,
  /** Whose lock is needed. It is taken before the one of the row, as everywhere. */
  person?: string | null,
): Promise<T> {
  const { task } = await authorizeTask({ core, db }, actor, id, 'member');
  return db.transaction(async (tx) => {
    if (person) await lock(tx, 'person', person, 'share');
    const [current] = await tx
      .select({ ...located, assigneeId: tasks.assigneeId })
      .from(tasks)
      .where(eq(tasks.id, task.id))
      .for('update');
    if (!current) throw new HttpError('task_not_found');
    const room = await authorizeThing(
      core,
      actor,
      current.roomId,
      'member',
      'task_not_found',
      authorizeAgain,
    );
    return change(tx, current, room);
  });
}

/** Changes the given fields and no others. When all of them have their value, nothing changes. */
export async function changeTask(
  dbs: Databases,
  actor: Actor,
  id: string,
  patch: TaskPatch,
): Promise<Task> {
  const { title, description, assigneeId, metadata, state } = patch;
  if (metadata) assertMetadataSize(metadata);
  const change = async (tx: Db, task: Locked) => {
    // Someone who has lost access since stays assigned, also when a form sends all its fields.
    if (assigneeId && assigneeId !== task.assigneeId) {
      await assertAssignable(dbs.core, task.roomId, assigneeId);
    }
    const differs: (SQL | undefined)[] = [
      title === undefined ? undefined : sql`${tasks.title} <> ${title}`,
      description === undefined
        ? undefined
        : sql`${tasks.description} is distinct from ${description}`,
      assigneeId === undefined
        ? undefined
        : sql`${tasks.assigneeId} is distinct from ${assigneeId}`,
      metadata === undefined
        ? undefined
        : sql`${tasks.metadata} <> ${JSON.stringify(metadata)}::jsonb`,
      state === undefined ? undefined : sql`${tasks.state} <> ${state}`,
    ];
    await tx
      .update(tasks)
      .set({
        ...{ title, description, assigneeId, metadata, state },
        ...(state === 'done' && {
          doneAt: sql`coalesce(${tasks.doneAt}, ${now})`,
          // An empty person is also a value, so the time decides.
          doneBy: sql`case when ${tasks.doneAt} is null then ${personOf(actor)} else ${tasks.doneBy} end`,
        }),
        ...(state === 'todo' && { doneAt: null, doneBy: null }),
        updatedAt: now,
      })
      .where(and(eq(tasks.id, task.id), or(...differs)));
    return findTask(tx, task.id);
  };
  return changeLocked(dbs, actor, id, change, assigneeId);
}

export async function deleteTask(dbs: Databases, actor: Actor, id: string): Promise<void> {
  await changeLocked(dbs, actor, id, async (tx, task, room) => {
    if (actor.kind === 'user' && room.role !== 'admin' && task.authorId !== actor.userId) {
      throw new CoreError('insufficient_role');
    }
    await tx.delete(tasks).where(eq(tasks.id, task.id));
  });
}

const isThing = (taskId: string, reference: Reference) => {
  const { type, id } = normalizeAttachment(reference);
  return and(eq(attachments.taskId, taskId), eq(attachments.type, type), eq(attachments.id, id));
};

const touch = (tx: Db, id: string) =>
  tx.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, id));

/** Attaching the same thing again changes nothing. */
export async function attach(
  dbs: Databases,
  actor: Actor,
  id: string,
  reference: Reference,
): Promise<{ task: Task; created: boolean }> {
  return changeLocked(dbs, actor, id, async (tx, task) => {
    const [existing] = await tx.select().from(attachments).where(isThing(task.id, reference));
    if (existing) return { task: await findTask(tx, task.id), created: false };
    const [total] = await tx
      .select({ count: count() })
      .from(attachments)
      .where(eq(attachments.taskId, task.id));
    if (!total || total.count >= MAX_ATTACHMENTS) throw tooMany();
    await tx.insert(attachments).values({
      ...normalizeAttachment(reference),
      ...{ taskId: task.id, roomId: task.roomId, addedBy: personOf(actor) },
    });
    await touch(tx, task.id);
    return { task: await findTask(tx, task.id), created: true };
  });
}

/** Detaching what is not attached changes nothing. */
export async function detach(
  dbs: Databases,
  actor: Actor,
  id: string,
  reference: Reference,
): Promise<void> {
  await changeLocked(dbs, actor, id, async (tx, task) => {
    const { rowCount } = await tx.delete(attachments).where(isThing(task.id, reference));
    if (rowCount) await touch(tx, task.id);
  });
}
