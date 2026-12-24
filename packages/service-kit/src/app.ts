import { randomUUID } from 'node:crypto';
import cors from '@fastify/cors';
import type { Database } from '@roomtree/core';
import Fastify, { type FastifyInstance, LogController } from 'fastify';
import {
  type FastifyPluginAsyncZod,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { addAuthentication } from './auth.js';
import type { Config } from './config.js';
import { handleError, handleNotFound } from './errors.js';
import { hooks, serializers } from './logging.js';
import { addOpenApi } from './openapi.js';
import { healthRoutes } from './routes/health.js';
import { memberRoutes } from './routes/members.js';
import { roomRoutes } from './routes/rooms.js';
import { spaceRoutes } from './routes/spaces.js';
import { userRoutes } from './routes/users.js';
import { createUpgrades } from './upgrades.js';

/**
 * A connection on which nothing moves for this long is closed, in either direction. Longer than any
 * time limit of a service, so that an error can still be answered.
 */
const CONNECTION_TIMEOUT_MS = 120_000;

export interface AppOptions {
  name: string;
  version: string;
  config: Config;
  db: Database;
  /** The service's own database, if it has one. Readiness then covers both. */
  ownDb?: Database | undefined;
  /** The routes that only this service has. */
  routes?: FastifyPluginAsyncZod | undefined;
  /** Where logs go. Standard output by default. */
  logStream?: { write(line: string): void } | undefined;
}

/** Creates the HTTP server with all common routes, without starting it. */
export async function createApp(options: AppOptions): Promise<FastifyInstance> {
  const { name, config, logStream } = options;
  const upgrades = createUpgrades(config.corsOrigins);
  const app = Fastify({
    http: { shouldUpgradeCallback: upgrades.isUpgrade },
    logger: {
      level: config.logLevel,
      base: { service: name },
      serializers,
      hooks,
      ...(logStream && { stream: logStream }),
    },
    logController: new LogController({ requestIdLogLabel: 'requestId' }),
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    genReqId: () => randomUUID(),
    // Open connections finish their requests during shutdown, instead of getting Fastify's own error format.
    return503OnClosing: false,
    // Counted before decoding, where one character of a 255-character ID can take nine.
    routerOptions: { maxParamLength: 255 * 9 },
    frameworkErrors: handleError,
  });
  upgrades.addTo(app);
  try {
    await setUp(app, options);
  } catch (error) {
    // Runs the `onClose` hooks, so that nothing a plugin opened keeps the process running.
    await app.close().catch((err) => app.log.error({ err }, 'Could not close after a failure'));
    throw error;
  }
  return app;
}

async function setUp(app: FastifyInstance, options: AppOptions): Promise<void> {
  const { name, version, config, db, ownDb, routes } = options;
  // Set when shutdown starts. A response then asks the client to close its connection; otherwise
  // shutdown waits for the keep-alive timeout of connections that were busy.
  let closing = false;
  app.addHook('preClose', async () => {
    closing = true;
  });
  app.addHook('onSend', async (_request, reply, payload) => {
    if (closing) reply.header('connection', 'close');
    return payload;
  });
  // Fastify accepts plain text by default; every body here is JSON.
  app.removeContentTypeParser('text/plain');
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(handleError);
  app.setNotFoundHandler(handleNotFound);

  // Before authentication, so that a browser can also read a 401 response.
  await app.register(cors, {
    origin: config.corsOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    maxAge: 600,
    // Every OPTIONS request is answered with 204, also without the preflight headers, instead of
    // with a 400 in plain text.
    strictPreflight: false,
  });
  await addOpenApi(app, { title: `Roomtree ${name}`, version });
  addAuthentication(app, db, config);

  await app.register(healthRoutes, { databases: ownDb ? [db, ownDb] : [db] });
  await app.register(roomRoutes, { db });
  await app.register(memberRoutes, { db });
  await app.register(spaceRoutes, { db });
  await app.register(userRoutes, { db });
  // biome-ignore lint/nursery/noMisusedPromises: Fastify awaits its plugins.
  if (routes) await app.register(routes);
  await app.ready();
}
