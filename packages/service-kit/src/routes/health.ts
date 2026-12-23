import type { Database } from '@roomtree/core';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

export const healthRoutes: FastifyPluginAsyncZod<{ databases: Database[] }> = async (
  app,
  { databases },
) => {
  // Probes run every few seconds and would drown other logs. A stricter LOG_LEVEL still applies.
  const stricter = ['fatal', 'silent'] as const;
  const quiet = stricter.find((level) => level === app.log.level) ?? 'error';
  const options = {
    config: { access: 'public' },
    schema: { hide: true },
    logLevel: quiet,
  } as const;

  app.get('/health/live', options, async () => ({ status: 'ok' }));

  app.get('/health/ready', options, async () => {
    await Promise.all(databases.map((db) => db.$client.query('select 1')));
    return { status: 'ok' };
  });
};
