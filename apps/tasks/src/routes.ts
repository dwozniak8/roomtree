import { type Database, DEFAULT_LIMIT } from '@roomtree/core';
import {
  anyAttachments,
  attachment,
  createTurns,
  HttpError,
  identityOf,
  idsQuery,
  LARGE_LISTS,
  LISTS,
  metadata,
  noContent,
  pageOf,
  pageQuery,
  roomParams,
  userId,
} from '@roomtree/service-kit';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { getTasks, listRoomTasks, listTasks } from './lists.js';
import {
  attach,
  changeTask,
  createTask,
  deleteTask,
  detach,
  getTask,
  MAX_ATTACHMENTS,
  type Task,
} from './tasks.js';

const MAX_FILTERS = 100;

const title = z.string().min(1).max(500);
const description = z.string().max(10_000).describe('Plain text; the service does not read it');
const state = z.enum(['todo', 'done']);
const assigneeId = userId.describe('At least a `member` of the room');

const attachmentSchema = z
  .object({
    ...attachment.shape,
    addedBy: z.string().nullable().describe('Null for the server key'),
    addedAt: z.iso.datetime(),
  })
  .meta({ id: 'Attachment' });

const taskSchema = z
  .object({
    id: z.uuid(),
    roomId: z.uuid(),
    title: z.string(),
    description: z.string().nullable(),
    metadata,
    state,
    assigneeId: z.string().nullable().describe('Stays when the person loses access to the room'),
    authorId: z.string().nullable().describe('Null for the server key'),
    clientId: z.string().nullable(),
    attachments: z
      .array(attachmentSchema)
      .describe('References to things in other services; they give no access'),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    doneAt: z.iso.datetime().nullable().describe('Null while the state is `todo`'),
    doneBy: z.string().nullable().describe('Null for the server key'),
  })
  .meta({ id: 'Task' });

const newTask = z.strictObject({
  title,
  description: description.nullish(),
  assigneeId: assigneeId.nullish(),
  metadata: metadata.optional(),
  attachments: anyAttachments.default([]).describe(`At most ${MAX_ATTACHMENTS}`),
  clientId: z
    .string()
    .min(1)
    .max(100)
    .optional()
    .describe('Sending the same ID again returns the first task'),
});

const patchBody = z
  .strictObject({
    title: title.optional(),
    description: description.nullish().describe('Null removes it'),
    assigneeId: assigneeId.nullish().describe('Null assigns nobody'),
    metadata: metadata.optional().describe('Replaces the stored object'),
    state: state.optional(),
  })
  .refine((body) => Object.keys(body).length, 'Send at least one field');

/** `type:id`. A type has no colon, but an ID can have some. */
const reference = z
  .string()
  .regex(/^[^:]+:/, 'Must be a type and an ID, such as chat.message:01a2')
  .transform((text) => {
    const colon = text.indexOf(':');
    return { type: text.slice(0, colon), id: text.slice(colon + 1) };
  })
  .pipe(attachment);

const listQuery = z.strictObject({
  ...pageQuery.shape,
  state: state.optional().describe('`done` lists the task that was finished last first'),
  assigneeId: userId.optional().describe('`me` is the owner of the token'),
  attachment: z
    .preprocess(
      (value) => (typeof value === 'string' ? [value] : value),
      z.array(reference).max(MAX_FILTERS),
    )
    .optional()
    .describe('A thing as `type:id`, such as `chat.message:01a2`; can be repeated up to 100 times'),
});

const tasksQuery = listQuery
  .extend({
    limit: pageQuery.shape.limit.removeDefault().optional().describe(`${DEFAULT_LIMIT} without it`),
    ids: idsQuery.shape.ids
      .optional()
      .describe(`${idsQuery.shape.ids.description}, and no filters`),
  })
  .refine(
    ({ ids, ...others }) => ids === undefined || !Object.keys(others).length,
    'Send either ids or filters',
  );

const attachmentParams = z.object({ id: z.string(), type: z.string(), attachmentId: z.string() });

function toBody(task: Task): z.infer<typeof taskSchema> {
  return {
    ...task,
    attachments: task.attachments.map((one) => ({
      ...one,
      addedAt: new Date(one.addedAt).toISOString(),
    })),
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    doneAt: task.doneAt?.toISOString() ?? null,
  };
}

export function taskRoutes(core: Database, db: Database): FastifyPluginAsyncZod {
  const dbs = { core, db };
  const [waitForList, waitForLargeList] = [createTurns(LISTS), createTurns(LARGE_LISTS)];
  return async (app) => {
    app.get(
      '/v1/rooms/:id/tasks',
      {
        config: { access: 'any' },
        preHandler: waitForList,
        schema: {
          operationId: 'listRoomTasks',
          summary: 'Tasks of a room, newest first',
          params: roomParams,
          querystring: listQuery,
          response: { 200: pageOf(taskSchema) },
        },
      },
      async (request) => {
        const { actor, params, query } = request;
        const { items, nextCursor } = await listRoomTasks(dbs, actor, params.id, query);
        return { items: items.map(toBody), nextCursor };
      },
    );

    app.post(
      '/v1/rooms/:id/tasks',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'createTask',
          summary: 'Create a task',
          params: roomParams,
          body: newTask,
          response: {
            200: taskSchema.describe('A task with this clientId exists already'),
            201: taskSchema,
          },
        },
      },
      async (request, reply) => {
        const { actor, params, body } = request;
        const { task, created } = await createTask(dbs, actor, params.id, body);
        return reply.code(created ? 201 : 200).send(toBody(task));
      },
    );

    app.get(
      '/v1/tasks',
      {
        config: { access: 'any' },
        preHandler: waitForList,
        schema: {
          operationId: 'listTasks',
          summary: 'Tasks from all rooms that the person can read, or tasks by ID',
          description:
            'With `ids`, those that are missing or not accessible are left out. Without `ids`, the route needs a user token.',
          querystring: tasksQuery,
          response: { 200: pageOf(taskSchema) },
        },
      },
      async (request, reply) => {
        const { ids, limit = DEFAULT_LIMIT, ...filters } = request.query;
        if (ids !== undefined) {
          const items = await getTasks(dbs, request.actor, ids.split(','), () =>
            waitForLargeList(request, reply),
          );
          return { items: items.map(toBody), nextCursor: null };
        }
        if (!request.identity) throw new HttpError('credentials_required');
        const { actor } = identityOf(request);
        const { items, nextCursor } = await listTasks(dbs, actor, { ...filters, limit });
        return { items: items.map(toBody), nextCursor };
      },
    );

    app.get(
      '/v1/tasks/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'getTask',
          summary: 'One task',
          params: roomParams,
          response: { 200: taskSchema },
        },
      },
      async (request) => toBody(await getTask(dbs, request.actor, request.params.id)),
    );

    app.patch(
      '/v1/tasks/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'changeTask',
          summary: 'Change the given fields of a task',
          params: roomParams,
          body: patchBody,
          response: { 200: taskSchema },
        },
      },
      async (request) =>
        toBody(await changeTask(dbs, request.actor, request.params.id, request.body)),
    );

    app.delete(
      '/v1/tasks/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'deleteTask',
          summary: 'Delete a task for good; for its author and admins',
          params: roomParams,
          response: { 204: noContent },
        },
      },
      async (request, reply) => {
        await deleteTask(dbs, request.actor, request.params.id);
        return reply.code(204).send();
      },
    );

    app.post(
      '/v1/tasks/:id/attachments',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'attach',
          summary: 'Attach a thing to a task',
          params: roomParams,
          body: attachment,
          response: {
            200: taskSchema.describe('It is attached already'),
            201: taskSchema,
          },
        },
      },
      async (request, reply) => {
        const { actor, params, body } = request;
        const { task, created } = await attach(dbs, actor, params.id, body);
        return reply.code(created ? 201 : 200).send(toBody(task));
      },
    );

    app.delete(
      '/v1/tasks/:id/attachments/:type/:attachmentId',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'detach',
          summary: 'Detach a thing from a task',
          params: attachmentParams,
          response: { 204: noContent },
        },
      },
      async (request, reply) => {
        const { id, type, attachmentId } = request.params;
        await detach(dbs, request.actor, id, { type, id: attachmentId });
        return reply.code(204).send();
      },
    );
  };
}
