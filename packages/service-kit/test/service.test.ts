import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createDatabase, listServices, migrate } from '@roomtree/core';
import { createIssuer, emptyDatabase } from '@roomtree/testing';
import { expect, type TestContext, test, vi } from 'vitest';
import { startService } from '../src/service.js';
import { baseEnv } from './helpers.js';

const options = { name: 'chat', version: '1.2.3' };
const fixture = fileURLToPath(new URL('./fixtures/service.mjs', import.meta.url));

test('a service refuses to start until the schema is migrated, then joins the directory', async () => {
  const url = await emptyDatabase();
  const { publicKeyPem } = await createIssuer();
  const env = { ...baseEnv, CORE_DATABASE_URL: url, JWT_PUBLIC_KEY: publicKeyPem, PORT: '0' };
  await expect(startService(options, env)).rejects.toThrow(/Run roomtree-core-migrate first/);

  const db = createDatabase(url);
  await migrate(db);
  const service = await startService(options, env);
  const health = await fetch(`http://127.0.0.1:${service.port}/health/ready`, {
    signal: AbortSignal.timeout(5_000),
  });
  expect(health.status).toBe(200);
  await vi.waitFor(async () =>
    expect(await listServices(db)).toEqual([
      { ...options, publicUrl: env.PUBLIC_URL, state: 'available' },
    ]),
  );
  await service.close();
  await expect(
    fetch(`http://127.0.0.1:${service.port}/health/live`, { signal: AbortSignal.timeout(5_000) }),
  ).rejects.toThrow();
  await db.$client.end();
});

test('invalid configuration stops the service before it connects', async () => {
  await expect(startService(options, {})).rejects.toThrow(/CORE_DATABASE_URL: is required/);
});

test('closing twice is harmless', async () => {
  const url = await migratedUrl();
  const { publicKeyPem } = await createIssuer();
  const service = await startService(options, {
    ...baseEnv,
    CORE_DATABASE_URL: url,
    JWT_PUBLIC_KEY: publicKeyPem,
    PORT: '0',
  });
  await service.close();
  await expect(service.close()).resolves.toBeUndefined();
});

test('a taken port closes the app, and is the error reported', async () => {
  const url = await migratedUrl();
  const { publicKeyPem } = await createIssuer();
  const taken = createServer().listen(0, '0.0.0.0');
  await once(taken, 'listening');
  const { port } = taken.address() as AddressInfo;
  let closed = false;
  const started = startService(
    {
      ...options,
      routes: () => async (app) => {
        app.addHook('onClose', async () => {
          closed = true;
          throw new Error('closing failed too');
        });
      },
    },
    { ...baseEnv, CORE_DATABASE_URL: url, JWT_PUBLIC_KEY: publicKeyPem, PORT: String(port) },
  );
  try {
    await expect(started).rejects.toThrow(/EADDRINUSE/);
    expect(closed).toBe(true);
  } finally {
    await new Promise((resolve) => taken.close(resolve));
  }
});

test('a failed heartbeat does not stop the service from answering', async () => {
  const url = await migratedUrl();
  const { publicKeyPem } = await createIssuer();
  const db = createDatabase(url);
  // The first heartbeat runs as the service starts, so the table is renamed before that.
  await db.$client.query('alter table services rename to services_away');
  const service = await startService(options, {
    ...baseEnv,
    CORE_DATABASE_URL: url,
    JWT_PUBLIC_KEY: publicKeyPem,
    PORT: '0',
  });
  const health = await fetch(`http://127.0.0.1:${service.port}/health/live`, {
    signal: AbortSignal.timeout(5_000),
  });
  expect(health.status).toBe(200);
  await db.$client.query('alter table services_away rename to services');
  await service.close();
  await db.$client.end();
});

/** A database with the current schema, as the URL of an empty database. */
async function migratedUrl(): Promise<string> {
  const url = await emptyDatabase();
  const db = createDatabase(url);
  await migrate(db);
  await db.$client.end();
  return url;
}

/** Environment for a child process: a migrated database and a key it can verify tokens with. */
async function childEnv(): Promise<NodeJS.ProcessEnv> {
  const { publicKeyPem } = await createIssuer();
  return { ...baseEnv, CORE_DATABASE_URL: await migratedUrl(), JWT_PUBLIC_KEY: publicKeyPem };
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

interface Child {
  process: ChildProcess;
  port: number;
  output(): string;
  exited: Promise<number | null>;
}

/** Starts the fixture. The child is killed when the test ends, even if the test hangs or fails. */
function runFixture(env: NodeJS.ProcessEnv, port: number, context: TestContext): Child {
  const child = spawn(process.execPath, [fixture], {
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  context.onTestFinished(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk));
  const exited = once(child, 'exit').then(([code]) => code as number | null);
  return { process: child, port, output: () => output, exited };
}

/** Polls the liveness route until the child answers, so no fixed sleep is needed. */
async function waitForLive(child: Child): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (child.process.exitCode !== null) throw new Error(`exited early: ${child.output()}`);
    const live = await fetch(`http://127.0.0.1:${child.port}/health/live`, {
      signal: AbortSignal.timeout(1_000),
    }).catch(() => null);
    if (live?.ok) return;
    await sleep(50);
  }
  throw new Error(`not live: ${child.output()}`);
}

/** Polls the child's output until it contains `text`. */
async function waitForOutput(child: Child, text: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!child.output().includes(text)) {
    if (child.process.exitCode !== null) throw new Error(`exited early: ${child.output()}`);
    if (Date.now() > deadline) throw new Error(`no "${text}": ${child.output()}`);
    await sleep(50);
  }
}

/** The exit code, or 'timeout' when the child is still running after `ms`. */
async function exitWithin(child: Child, ms: number): Promise<number | null | 'timeout'> {
  return Promise.race([child.exited, sleep(ms).then(() => 'timeout' as const)]);
}

test.concurrent('SIGTERM lets a request in progress finish on a keep-alive connection', async (context) => {
  const child = runFixture(await childEnv(), await freePort(), context);
  await waitForLive(child);
  const base = `http://127.0.0.1:${child.port}`;
  // A finished request leaves its keep-alive connection open for the next one.
  await (await fetch(`${base}/health/live`, { signal: AbortSignal.timeout(5_000) })).text();
  const slow = fetch(`${base}/v1/slow`, { signal: AbortSignal.timeout(10_000) });
  await waitForOutput(child, 'slow request started');
  child.process.kill('SIGTERM');
  const response = await slow;
  expect(response.status).toBe(200);
  await response.text();
  expect(await exitWithin(child, 5_000)).toBe(0);
});

test.concurrent('SIGTERM stops a service within its time limit when a request is half sent', async (context) => {
  const child = runFixture(await childEnv(), await freePort(), context);
  await waitForLive(child);
  const socket: Socket = connect(child.port, '127.0.0.1');
  context.onTestFinished(() => {
    socket.destroy();
  });
  await once(socket, 'connect');
  const live = await fetch(`http://127.0.0.1:${child.port}/health/live`, {
    signal: AbortSignal.timeout(5_000),
  });
  expect(live.status).toBe(200);
  await live.text();
  socket.write('GET /v1/slow HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  // Nothing observable shows that the server has read these bytes, so a short delay is the only
  // option. Without it, shutdown could start before the request is parsed and exit at once.
  await sleep(200);
  child.process.kill('SIGTERM');
  // The service's limit is 8 seconds; the rest is margin.
  expect(await exitWithin(child, 15_000)).toBe(1);
}, 45_000);

test.concurrent('an error while closing is printed without its data', async (context) => {
  const child = runFixture(
    { ...(await childEnv()), FAIL_ON_CLOSE: '1' },
    await freePort(),
    context,
  );
  await waitForLive(child);
  child.process.kill('SIGTERM');
  expect(await exitWithin(child, 10_000)).toBe(1);
  expect(child.output()).not.toContain('secret detail');
  expect(child.output()).toContain('Failed query');
});

test.concurrent('an unreachable database is reported without the password', async (context) => {
  const env = {
    ...(await childEnv()),
    CORE_DATABASE_URL: 'postgres://roomtree:hunter2-secret@127.0.0.1:1/core',
  };
  const child = runFixture(env, await freePort(), context);
  expect(await exitWithin(child, 10_000)).toBe(1);
  expect(child.output()).toContain('Cannot reach the core database');
  expect(child.output()).not.toContain('hunter2-secret');
});

test.concurrent('a newer schema starts and logs a warning', async (context) => {
  const base = await childEnv();
  const env = { ...base, LOG_LEVEL: 'warn' };
  const db = createDatabase(String(base.CORE_DATABASE_URL));
  await db.$client.query(
    "insert into drizzle.__drizzle_migrations (hash, created_at) values ('x', 99999999999999)",
  );
  await db.$client.end();
  const child = runFixture(env, await freePort(), context);
  await waitForLive(child);
  child.process.kill('SIGTERM');
  expect(await exitWithin(child, 5_000)).toBe(0);
  expect(child.output()).toContain('The core schema is newer than this service');
});
