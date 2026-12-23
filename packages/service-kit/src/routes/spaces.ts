import { createSpace, type Database, listSpaces } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  externalId,
  metadata,
  name,
  pageOf,
  pageQuery,
  roomSchema,
  toRoomBody,
  toRoomPage,
} from '../schemas.js';

export const spaceRoutes: FastifyPluginAsyncZod<{ db: Database }> = async (app, { db }) => {
  app.post(
    '/v1/spaces',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'createSpace',
        summary: 'Create a space',
        body: z.strictObject({
          name,
          externalId: externalId.optional(),
          metadata: metadata.optional(),
        }),
        response: { 201: roomSchema },
      },
    },
    async (request, reply) => reply.code(201).send(toRoomBody(await createSpace(db, request.body))),
  );

  app.get(
    '/v1/spaces',
    {
      config: { access: 'server' },
      schema: {
        operationId: 'listSpaces',
        summary: 'List spaces',
        querystring: pageQuery.extend({ externalId: externalId.optional() }),
        response: { 200: pageOf(roomSchema) },
      },
    },
    async (request) => toRoomPage(await listSpaces(db, request.query)),
  );
};
