import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  createDatabase,
  type Database,
  getSchemaState,
  HEARTBEAT_INTERVAL_MS,
  heartbeat,
  isUnavailable,
  type ServiceRegistration,
} from '@roomtree/core';
import closeWithGrace from 'close-with-grace';
import type { FastifyBaseLogger } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { createApp } from './app.js';
import { loadConfig, StartupError } from './config.js';
import { describeError } from './logging.js';

/** Below the 10 seconds Docker waits before it kills a container. */
const SHUTDOWN_LIMIT_MS = 8_000;

export interface ServiceOptions {
  /** Identifies the service in the directory. Replicas share it. */
  name: string;
  version: string;
  /** The routes that only this service has. */
  routes?: ((db: Database) => FastifyPluginAsyncZod) | undefined;
}

export interface RunningService {
  port: number;
  /**
   * Finishes the requests in progress, then disconnects from the database. Calling it again
   * returns the same promise.
   */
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
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const schema = await getSchemaState(db);
    if (schema === 'outdated') {
      throw new StartupError('The core schema is outdated. Run roomtree-core-migrate first.');
    }
    const started = await createApp({ name, version, config, db, routes: routes?.(db) });
    app = started;
    if (schema === 'newer') started.log.warn('The core schema is newer than this service');
    await started.listen({ host: '0.0.0.0', port: config.port });
    const leave = joinDirectory(db, { name, version, publicUrl: config.publicUrl }, started.log);
    let closing: Promise<void> | undefined;
    return {
      port: (started.server.address() as AddressInfo).port,
      close: () => {
        closing ??= shutDown([() => started.close(), () => leave(), () => db.$client.end()]);
        return closing;
      },
    };
  } catch (error) {
    // A failure to close is only printed, so that the startup error stays the one reported.
    await shutDown([async () => app?.close(), () => db.$client.end()]).catch(printError);
    throw error;
  }
}

/** Runs every step, even when an earlier one fails. The first failure is the one thrown. */
async function shutDown(steps: (() => Promise<unknown>)[]): Promise<void> {
  let failure: { error: unknown } | undefined;
  for (const step of steps) {
    try {
      await step();
    } catch (error) {
      // The first failure is thrown; later ones are printed so that none is lost.
      if (failure) printError(error);
      else failure = { error };
    }
  }
  if (failure) throw failure.error;
}

/** Runs a service as the main program of a container. */
export async function runService(options: ServiceOptions): Promise<void> {
  let service: RunningService;
  try {
    service = await startService(options, process.env);
  } catch (error) {
    printError(error);
    process.exitCode = 1;
    return;
  }
  // Handles SIGINT and SIGTERM, a second signal, and errors, then exits the process.
  closeWithGrace(
    {
      delay: SHUTDOWN_LIMIT_MS,
      logger: { error: printError },
      // Node documents these signals as unsafe to handle after a real fault.
      skip: ['SIGSEGV', 'SIGBUS', 'SIGFPE', 'SIGILL'],
    },
    async ({ err }) => {
      if (err) printError(err);
      await service.close();
    },
  );
}

/** Prints an error without the data it carries. Only known problems get their own text. */
function printError(error: unknown): void {
  if (typeof error === 'string') {
    console.error(error);
    return;
  }
  if (error instanceof StartupError) {
    console.error(error.message);
    return;
  }
  if (isUnavailable(error)) console.error('Cannot reach the core database');
  console.error(JSON.stringify(describeError(error)));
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
