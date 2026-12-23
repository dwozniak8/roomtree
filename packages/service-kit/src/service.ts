import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createDatabase,
  type Database,
  getSchemaState,
  HEARTBEAT_INTERVAL_MS,
  heartbeat,
  type ServiceRegistration,
} from '@roomtree/core';
import type { FastifyBaseLogger } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { createApp } from './app.js';
import { loadConfig, StartupError } from './config.js';
import { describeError } from './logging.js';

export interface ServiceOptions {
  /** Identifies the service in the directory. Replicas share it. */
  name: string;
  version: string;
  /** The routes that only this service has. */
  routes?: ((db: Database) => FastifyPluginAsyncZod) | undefined;
}

export interface RunningService {
  port: number;
  /** Finishes the requests in progress, then disconnects from the database. */
  close(): Promise<void>;
}

/** Checks the configuration and schema, starts listening and joins the directory. */
export async function startService(
  options: ServiceOptions,
  env: NodeJS.ProcessEnv,
): Promise<RunningService> {
  const { name, version, routes } = options;
  const config = loadConfig(env);
  const db = createDatabase(config.coreDatabaseUrl);
  try {
    const schema = await getSchemaState(db);
    if (schema === 'outdated') {
      throw new StartupError('The core schema is outdated. Run roomtree-core-migrate first.');
    }
    const app = await createApp({ name, version, config, db, routes: routes?.(db) });
    if (schema === 'newer') app.log.warn('The core schema is newer than this service');
    await app.listen({ host: '0.0.0.0', port: config.port });
    const leave = joinDirectory(db, { name, version, publicUrl: config.publicUrl }, app.log);
    return {
      port: (app.server.address() as AddressInfo).port,
      close: async () => {
        await app.close();
        await leave();
        await db.$client.end();
      },
    };
  } catch (error) {
    await db.$client.end();
    throw error;
  }
}

/** Runs a service as the main program of a container. */
export async function runService(options: ServiceOptions): Promise<void> {
  try {
    const service = await startService(options, process.env);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      process.once(signal, () => void service.close());
    }
  } catch (error) {
    const expected = error instanceof StartupError;
    console.error(expected ? error.message : JSON.stringify(describeError(error)));
    process.exitCode = 1;
  }
}

/** Reports the service as available until the returned function is called. */
function joinDirectory(db: Database, service: ServiceRegistration, log: FastifyBaseLogger) {
  const controller = new AbortController();
  const { signal } = controller;
  const loop = async () => {
    while (!signal.aborted) {
      await heartbeat(db, service).catch((err) => log.warn({ err }, 'The heartbeat failed'));
      await sleep(HEARTBEAT_INTERVAL_MS, undefined, { signal }).catch(() => {});
    }
  };
  const done = loop();
  return () => {
    controller.abort();
    return done;
  };
}
