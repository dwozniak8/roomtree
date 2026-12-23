import { type Database, listMembers, putMember, removeMember } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  memberSchema,
  noContent,
  pageOf,
  pageQuery,
  role,
  roomParams,
  userParams,
} from '../schemas.js';

const memberParams = roomParams.extend(userParams.shape);

export const memberRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.get(
    '/v1/rooms/:id/members',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'listMembers',
        summary: 'Direct and inherited members; emails only with the server key',
        params: roomParams,
        querystring: pageQuery,
        response: { 200: pageOf(memberSchema) },
      },
    },
    (request) => listMembers(db, request.actor, request.params.id, request.query),
  );

  app.put(
    '/v1/rooms/:id/members/:userId',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'putMember',
        summary: 'Add a member or change their role',
        params: memberParams,
        body: z.strictObject({ role }),
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      const { id, userId } = request.params;
      await putMember(db, request.actor, id, userId, request.body.role);
      return reply.code(204).send();
    },
  );

  app.delete(
    '/v1/rooms/:id/members/:userId',
    {
      config: { access: 'any' },
      schema: {
        operationId: 'removeMember',
        summary: 'Remove a direct membership',
        params: memberParams,
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      await removeMember(db, request.actor, request.params.id, request.params.userId);
      return reply.code(204).send();
    },
  );
};
