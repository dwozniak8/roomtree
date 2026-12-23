import { type Database, listServices, removeService } from '@roomtree/core';
import { noContent, pageOf } from '@roomtree/service-kit';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';

const serviceSchema = z
  .object({
    name: z.string(),
    publicUrl: z.string(),
    version: z.string(),
    state: z.enum(['available', 'unavailable']),
  })
  .meta({ id: 'Service' });

export function directoryRoutes(db: Database): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/v1/services',
      {
        config: { access: 'any' },
        schema: {
          operationId: 'listServices',
          summary: 'Services of this installation; always a single page',
          response: { 200: pageOf(serviceSchema) },
        },
      },
      async () => ({ items: await listServices(db), nextCursor: null }),
    );

    app.delete(
      '/v1/services/:name',
      {
        config: { access: 'server' },
        schema: {
          operationId: 'removeService',
          summary: 'Remove an uninstalled service from the directory',
          params: z.object({ name: z.string() }),
          response: { 204: noContent },
        },
      },
      async (request, reply) => {
        await removeService(db, request.params.name);
        return reply.code(204).send();
      },
    );
  };
}
