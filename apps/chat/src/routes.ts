import type { Database, Page } from '@roomtree/core';
import {
  attachments,
  createTurns,
  identityOf,
  idsQuery,
  LARGE_LISTS,
  LISTS,
  metadata,
  name,
  noContent,
  pageOf,
  pageQuery,
  roomParams,
  roomSchema,
  toRoomBody,
  userId,
} from '@roomtree/service-kit';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { messageSchema, toBody, unreadSchema } from './bodies.js';
import { listUnread, markRead, setFollowing } from './following.js';
import { addLive } from './live/live.js';
import type { LiveOptions } from './live/options.js';
import {
  deleteMessage,
  editMessage,
  getMessage,
  getMessages,
  listMessages,
  type Message,
  openThread,
  sendMessage,
} from './messages.js';

const MAX_TEXT = 10_000;
const MAX_MENTIONS = 50;

const text = z.string().max(MAX_TEXT);
const mentions = z
  .array(userId)
  .max(MAX_MENTIONS)
  .refine((ids) => new Set(ids).size === ids.length, 'The same person is mentioned twice');
const number = z.coerce.number().int().min(0);

const newMessage = z
  .strictObject({
    text: text.default(''),
    mentions: mentions.default([]),
    metadata: metadata.nullish(),
    attachments: attachments.default([]),
    clientId: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Sending the same ID again returns the first message'),
    authorId: userId.optional().describe('Server key only; without it, a system message'),
  })
  .refine(
    (body) => body.text || body.metadata || body.attachments.length,
    'Send text, attachments or metadata',
  );

const patchBody = z
  .strictObject({
    text: text.optional(),
    mentions: mentions.optional().describe('Replaces the stored list'),
    metadata: metadata.nullish().describe('Replaces the stored object; null removes it'),
    attachments: attachments.optional().describe('Replaces the stored list'),
  })
  .refine((body) => Object.keys(body).length, 'Send at least one field');

const messageQuery = z
  .strictObject({
    limit: pageQuery.shape.limit,
    cursor: number.optional().describe('Continues with older messages'),
    changedAfter: number
      .optional()
      .describe('Returns the messages changed after this number, oldest change first'),
  })
  .refine(
    (query) => query.cursor === undefined || query.changedAfter === undefined,
    'Send either cursor or changedAfter; nextCursor of a list of changes is the next changedAfter',
  );

const unreadQuery = z.strictObject({ limit: pageQuery.shape.limit, cursor: z.uuid().optional() });

const toPageBody = <T extends Page<Message>>(page: T) => ({
  ...page,
  items: page.items.map(toBody),
});

export function chatRoutes(
  core: Database,
  db: Database,
  live?: Partial<LiveOptions>,
): FastifyPluginAsyncZod {
  const dbs = { core, db };
  const [waitForList, waitForLargeList] = [createTurns(LISTS), createTurns(LARGE_LISTS)];
  return async (app) => {
    addLive(app, dbs, live);
    app.get(
      '/v1/rooms/:id/messages',
      {
        config: { access: 'any' },
        preHandler: waitForList,
        schema: {
          operationId: 'listMessages',
          summary: 'History of a room, newest first, or its changes since a number',
          params: roomParams,
          querystring: messageQuery,
          response: { 200: pageOf(messageSchema).extend({ lastNumber: z.int() }) },
        },
      },
      async (request) =>
        toPageBody(await listMessages(dbs, request.actor, request.params.id, request.query)),
    );

    app.post(
      '/v1/rooms/:id/messages',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'sendMessage',
          summary: 'Send a message',
          params: roomParams,
          body: newMessage,
          response: {
            200: messageSchema.describe('A message with this clientId exists already'),
            201: messageSchema,
          },
        },
      },
      async (request, reply) => {
        const { actor, params, body } = request;
        const { message, created } = await sendMessage(dbs, actor, params.id, body);
        return reply.code(created ? 201 : 200).send(toBody(message));
      },
    );

    app.get(
      '/v1/messages',
      {
        config: { access: 'any' },
        preHandler: waitForList,
        schema: {
          operationId: 'getMessages',
          summary: 'Messages by ID; those that are missing or not accessible are left out',
          querystring: idsQuery,
          response: { 200: z.object({ items: z.array(messageSchema) }) },
        },
      },
      async (request, reply) => {
        const items = await getMessages(dbs, request.actor, request.query.ids.split(','), () =>
          waitForLargeList(request, reply),
        );
        return { items: items.map(toBody) };
      },
    );

    app.get(
      '/v1/messages/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'getMessage',
          summary: 'One message',
          params: roomParams,
          response: { 200: messageSchema },
        },
      },
      async (request) => toBody(await getMessage(dbs, request.actor, request.params.id)),
    );

    app.patch(
      '/v1/messages/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'editMessage',
          summary: 'Edit a message; only its author and the server can',
          params: roomParams,
          body: patchBody,
          response: { 200: messageSchema },
        },
      },
      async (request) =>
        toBody(await editMessage(dbs, request.actor, request.params.id, request.body)),
    );

    app.delete(
      '/v1/messages/:id',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'deleteMessage',
          summary: 'Erase the content of a message for good',
          params: roomParams,
          response: { 204: noContent },
        },
      },
      async (request, reply) => {
        await deleteMessage(dbs, request.actor, request.params.id);
        return reply.code(204).send();
      },
    );

    app.post(
      '/v1/messages/:id/thread',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'openThread',
          summary: 'Open the thread of a message',
          params: roomParams,
          body: z.strictObject({ name }),
          response: {
            200: roomSchema.describe('The message already has this thread'),
            201: roomSchema,
          },
        },
      },
      async (request, reply) => {
        const { actor, params, body } = request;
        const { room, created } = await openThread(dbs, actor, params.id, body.name);
        return reply.code(created ? 201 : 200).send(toRoomBody(room));
      },
    );

    app.get(
      '/v1/unread',
      {
        config: { access: 'user' },
        schema: {
          operationId: 'listUnread',
          summary: 'Followed rooms with unread messages',
          querystring: unreadQuery,
          response: { 200: pageOf(unreadSchema) },
        },
      },
      (request) => listUnread(core, db, identityOf(request).actor, request.query),
    );

    app.put(
      '/v1/rooms/:id/read',
      {
        config: { access: 'user' },
        schema: {
          operationId: 'markRead',
          summary: 'Mark the messages up to a number as read',
          params: roomParams,
          body: z.strictObject({ number: z.int().min(0) }),
          response: { 204: noContent },
        },
      },
      async (request, reply) => {
        const { actor } = identityOf(request);
        await markRead(core, db, actor, request.params.id, request.body.number);
        return reply.code(204).send();
      },
    );

    for (const [method, following] of [
      ['PUT', true],
      ['DELETE', false],
    ] as const) {
      app.route({
        method,
        url: '/v1/rooms/:id/follow',
        config: { access: 'user' },
        schema: {
          operationId: following ? 'followRoom' : 'unfollowRoom',
          summary: following
            ? 'Count the unread messages of a room'
            : 'Stop counting them, until a mention',
          params: roomParams,
          response: { 204: noContent },
        },
        handler: async (request, reply) => {
          const { actor } = identityOf(request);
          await setFollowing(core, db, actor, request.params.id, following);
          return reply.code(204).send();
        },
      });
    }
  };
}
