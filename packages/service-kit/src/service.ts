import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type CoreEvent,
  consumeEvents,
  createDatabase,
  type Database,
  getSchemaState,
  HEARTBEAT_INTERVAL_MS,
  heartbeat,
  isUnavailable,
  registerConsumer,
} from '@roomtree/core';
import closeWithGrace from 'close-with-grace';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { z } from 'zod';
import { createApp } from './app.js';
import { type Config, loadConfig, StartupError } from './config.js';
import { describeError } from './logging.js';

/** Below the 10 seconds Docker waits before it kills a container. */
const SHUTDOWN_LIMIT_MS = 8_000;

/** How soon a service notices an event, and how long it waits after a failure. */
const EVENT_INTERVAL_MS = 1_000;

export interface OwnDatabase {
  migrationsFolder: string;
  /** The command that applies the migrations, for the message about an outdated schema. */
  migrateCommand: string;
}

interface CommonOptions {
  /** Identifies the service in the directory. Replicas share it. */
  name: string;
  version: string;
}

interface WithoutDatabase extends CommonOptions {
  database?: undefined;
  /** The routes that only this service has. */
  routes?: ((core: Database) => FastifyPluginAsyncZod) | undefined;
}

interface WithDatabase<Own, Connected> extends CommonOptions {
  /** Makes `DATABASE_URL` required. */
  database: OwnDatabase;
  /** An object schema of the variables that only this service has. They end up in `config.own`. */
  variables?: z.ZodType<Own> | undefined;
  /**
   * Prepares what the service needs besides its databases, and checks it before the service
   * listens. Throw a `StartupError` to stop with a message for the operator.
   */
  connect?: ((config: Config<Own>) => Promise<Connected>) | undefined;
  /** `connected` is the result of `connect`. */
  routes: (core: Database, own: Database, connected: Connected) => FastifyPluginAsyncZod;
  /**
   * Handles the events of `core`, at least once and in order, so it must be idempotent. Replicas
   * share the work.
   */
  onEvent: (event: CoreEvent, own: Database) => Promise<void>;
  /** Runs now and after every interval in each replica, until the service stops. */
  task?: BackgroundTask<Connected> | undefined;
}

export interface BackgroundTask<Connected> {
  intervalMs: number;
  /** A failure is logged, and the task runs again after the interval. */
  run: (own: Database, connected: Connected, signal: AbortSignal) => Promise<unknown>;
}

export type ServiceOptions<Own = undefined, Connected = undefined> =
  WithoutDatabase | WithDatabase<Own, Connected>;

export interface RunningService {
  port: number;
  /**
   * Finishes the requests in progress, then disconnects from the database. Calling it again
   * returns the same promise.
   */
  close(): Promise<void>;
}

/** Checks the configuration and schema, starts listening and joins the directory. */
export async function startService<Own = undefined, Connected = undefined>(
  options: ServiceOptions<Own, Connected>,
  env: NodeJS.ProcessEnv,
): Promise<RunningService> {
  const { name, version, database } = options;
  const config = loadConfig<Own>(env, {
    ownDatabase: Boolean(database),
    variables: options.database && options.variables,
  });
  const db = createDatabase(config.coreDatabaseUrl);
  const ownDb = config.databaseUrl ? createDatabase(config.databaseUrl) : undefined;
  let app: Awaited<ReturnType<typeof createApp>> | undefined;
  try {
    const schema = await getSchemaState(db);
    if (schema === 'outdated') {
      throw new StartupError('The core schema is outdated. Run roomtree-core-migrate first.');
    }
    const ownSchema = ownDb && database && (await getSchemaState(ownDb, database.migrationsFolder));
    if (ownSchema === 'outdated') {
      throw new StartupError(
        `The ${name} schema is outdated. Run ${database?.migrateCommand} first.`,
      );
    }
    // Without `connect`, the type of `connected` is `undefined`.
    const connected = (options.database && (await options.connect?.(config))) as Connected;
    const started = await createApp({
      name,
      version,
      config,
      db,
      ownDb,
      routes: options.database
        ? ownDb && options.routes(db, ownDb, connected)
        : options.routes?.(db),
    });
    app = started;
    if (schema === 'newer') started.log.warn('The core schema is newer than this service');
    if (ownSchema === 'newer') started.log.warn(`The ${name} schema is newer than this service`);
    // Before the first request: later events are then never missed.
    if (ownDb) await registerConsumer(db, name);
    await started.listen({ host: '0.0.0.0', port: config.port });
    const registration = { name, version, publicUrl: config.publicUrl };
    const stop = [
      repeat(
        HEARTBEAT_INTERVAL_MS,
        () => heartbeat(db, registration),
        (err) => started.log.warn({ err }, 'The heartbeat failed'),
      ),
    ];
    if (ownDb && options.database) {
      const { onEvent, task } = options;
      stop.push(
        repeat(
          EVENT_INTERVAL_MS,
          (signal) => handleEvents(db, name, (event) => onEvent(event, ownDb), signal),
          (err) => started.log.error({ err }, 'Handling an event of core failed'),
        ),
      );
      if (task) {
        stop.push(
          repeat(
            task.intervalMs,
            (signal) => task.run(ownDb, connected, signal),
            (err) => started.log.error({ err }, 'The background task failed'),
          ),
        );
      }
    }
    let closing: Promise<void> | undefined;
    return {
      port: (started.server.address() as AddressInfo).port,
      close: () => {
        closing ??= shutDown([
          () => started.close(),
          () => Promise.all(stop.map((end) => end())),
          async () => ownDb?.$client.end(),
          () => db.$client.end(),
        ]);
        return closing;
      },
    };
  } catch (error) {
    // A failure to close is only printed, so that the startup error stays the one reported.
    await shutDown([
      async () => app?.close(),
      async () => ownDb?.$client.end(),
      () => db.$client.end(),
    ]).catch(printError);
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
export async function runService<Own = undefined, Connected = undefined>(
  options: ServiceOptions<Own, Connected>,
): Promise<void> {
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
  if (isUnavailable(error)) console.error('Cannot reach a database');
  console.error(JSON.stringify(describeError(error)));
}

/** Handles every waiting event, batch by batch. */
async function handleEvents(
  db: Database,
  service: string,
  handle: (event: CoreEvent) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted && (await consumeEvents(db, service, handle))) {
    // Another batch may be waiting.
  }
}

/** Runs a task now and after every interval, until the returned function is called. */
function repeat(
  intervalMs: number,
  task: (signal: AbortSignal) => Promise<unknown>,
  onError: (error: unknown) => void,
): () => Promise<void> {
  const controller = new AbortController();
  const { signal } = controller;
  const loop = async () => {
    while (!signal.aborted) {
      await task(signal).catch(onError);
      await sleep(intervalMs, undefined, { signal }).catch(() => {});
    }
  };
  const done = loop();
  return () => {
    controller.abort();
    return done;
  };
}
