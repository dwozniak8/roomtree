import {
  CoreError,
  createChild,
  type Database,
  deleteRoom,
  getRoom,
  getUser,
  listChildren,
  listEntryRooms,
  updateRoom,
} from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { identityOf } from '../auth.js';
import {
  externalId,
  metadata,
  name,
  noContent,
  pageOf,
  pageQuery,
  role,
  roomParams,
  roomSchema,
  toRoomBody,
  toRoomPage,
  userId,
  userSchema,
} from '../schemas.js';

const MAX_INITIAL_MEMBERS = 100;

// Unknown fields are refused: a misspelled `isPrivate` must not create a public room.
const childBody = z.strictObject({
  name,
  type: z.enum(['room', 'thread']).default('room'),
  isPrivate: z.boolean().default(false),
  metadata: metadata.optional(),
  externalId: externalId.optional().describe('Server key only'),
  members: z.array(z.strictObject({ userId, role })).max(MAX_INITIAL_MEMBERS).optional(),
});

const patchBody = z.strictObject({
  name: name.optional(),
  isPrivate: z.boolean().optional(),
  metadata: metadata.optional().describe('Replaces the stored object'),
});

export const roomRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.get(
    '/v1/me',
    {
      config: { access: 'user' },
      schema: {
        operationId: 'getMe',
        summary: 'The profile, starting room and role of the token owner',
        response: {
          200: z.object({
            user: userSchema,
            room: roomSchema.nullable(),
            role: role.nullable(),
          }),
        },
      },
    },
    async (request) => {
      const { actor, roomId } = identityOf(request);
      const user = await getUser(db, actor.userId);
      const room = await getRoom(db, actor, roomId).catch((error) => {
        if (error instanceof CoreError && error.code === 'room_not_found') return null;
        throw error;
      });
      return { user, room: room && toRoomBody(room), role: room?.role ?? null };
    },
  );

  app.get(
    '/v1/rooms',
    {
      config: { access: 'user' },
      schema: {
        operationId: 'listRooms',
        summary: 'Accessible rooms whose parent is inaccessible or absent',
        querystring: pageQuery,
        response: { 200: pageOf(roomSchema) },
      },
    },
    async (request) =>
      toRoomPage(await listEntryRooms(db, identityOf(request).actor, request.query)),
  );

  app.get(
    '/v1/rooms/:id',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'getRoom',
        summary: 'Room details',
        params: roomParams,
        response: { 200: roomSchema },
      },
    },
    async (request) => toRoomBody(await getRoom(db, request.actor, request.params.id)),
  );

  app.get(
    '/v1/rooms/:id/children',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'listChildren',
        summary: 'Accessible direct child rooms',
        params: roomParams,
        querystring: pageQuery,
        response: { 200: pageOf(roomSchema) },
      },
    },
    async (request) =>
      toRoomPage(await listChildren(db, request.actor, request.params.id, request.query)),
  );

  app.post(
    '/v1/rooms/:id/children',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'createChild',
        summary: 'Create a child room',
        params: roomParams,
        body: childBody,
        response: { 201: roomSchema },
      },
    },
    async (request, reply) => {
      const room = await createChild(db, request.actor, request.params.id, request.body);
      return reply.code(201).send(toRoomBody(room));
    },
  );

  app.patch(
    '/v1/rooms/:id',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'updateRoom',
        summary: 'Change the name, privacy or metadata',
        params: roomParams,
        body: patchBody,
        response: { 200: roomSchema },
      },
    },
    async (request) =>
      toRoomBody(await updateRoom(db, request.actor, request.params.id, request.body)),
  );

  app.delete(
    '/v1/rooms/:id',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'deleteRoom',
        summary: 'Permanently delete a room with everything below it',
        params: roomParams,
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      await deleteRoom(db, request.actor, request.params.id);
      return reply.code(204).send();
    },
  );
};
