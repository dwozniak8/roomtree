import { type Database, deleteUser, getUser, putUser } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { avatarUrl, email, name, noContent, userParams, userSchema } from '../schemas.js';

export const userRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.put(
    '/v1/users/:userId',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'putUser',
        summary:
          'Create, replace, disable or restore a user; an omitted `email` or `avatarUrl` is cleared, an omitted `disabled` keeps its value',
        params: userParams,
        body: z.strictObject({
          name,
          email: email.nullish(),
          avatarUrl: avatarUrl.nullish(),
          disabled: z.boolean().optional(),
        }),
        response: { 200: userSchema },
      },
    },
    (request) => putUser(db, request.params.userId, request.body),
  );

  app.get(
    '/v1/users/:userId',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'getUser',
        summary: 'Profile and state of a user',
        params: userParams,
        response: { 200: userSchema },
      },
    },
    (request) => getUser(db, request.params.userId),
  );

  app.delete(
    '/v1/users/:userId',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'deleteUser',
        summary: 'Erase the profile and memberships of a user',
        params: userParams,
        response: { 204: noContent },
      },
    },
    async (request, reply) => {
      await deleteUser(db, request.params.userId);
      return reply.code(204).send();
    },
  );
};
