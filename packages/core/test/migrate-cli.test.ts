import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { emptyDatabase } from '@roomtree/testing';
import pg from 'pg';
import { expect, test } from 'vitest';

const command = fileURLToPath(new URL('../dist/migrate-cli.js', import.meta.url));
const password = 'hunter2-not-for-logs';

/** Runs the built command, as a deployment does. */
function run(url?: string): Promise<{ code: unknown; stdout: string; stderr: string }> {
  const { CORE_DATABASE_URL: _, ...env } = process.env;
  if (url !== undefined) env.CORE_DATABASE_URL = url;
  return new Promise((resolve) => {
    execFile(process.execPath, [command], { env }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
}

function expectShortFailure({ code, stdout, stderr }: Awaited<ReturnType<typeof run>>): void {
  expect(code).toBe(1);
  expect(stdout).toBe('');
  expect(stderr.trim().split('\n').length).toBeLessThanOrEqual(2);
  expect(stderr).not.toMatch(/^\s+at /m);
  expect(stderr).not.toContain(password);
}

async function unusedPort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

test('it migrates the database and says so', async () => {
  const result = await run(await emptyDatabase());
  expect(result).toEqual({ code: 0, stdout: 'The core schema is up to date\n', stderr: '' });
});

test('it asks for CORE_DATABASE_URL', async () => {
  const result = await run();
  expectShortFailure(result);
  expect(result.stderr).toContain('CORE_DATABASE_URL is required');
});

test('a database that does not exist is named as the reason', async () => {
  const url = new URL(await emptyDatabase());
  // A role with its own password, so that the output can be searched for it.
  const role = `r_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query(`create role ${role} login password '${password}'`);
  await admin.end();
  url.username = role;
  url.password = password;
  url.pathname = '/no_such_database';

  const result = await run(url.toString());
  expectShortFailure(result);
  expect(result.stderr).toBe(
    'The migration failed: database "no_such_database" does not exist (3D000)\n',
  );
});

test('a value that is not a PostgreSQL address is refused without repeating it', async () => {
  const result = await run(`ada:${password}@localhost:5432/roomtree`);
  expectShortFailure(result);
  expect(result.stderr).toBe('CORE_DATABASE_URL must be a postgres:// URL\n');
});

test('a server that never answers is reported as a timeout', async () => {
  const silent = createServer(() => {}).listen(0, '127.0.0.1');
  await once(silent, 'listening');
  const { port } = silent.address() as AddressInfo;
  const result = await run(`postgres://ada:${password}@127.0.0.1:${port}/roomtree`);
  silent.close();
  expectShortFailure(result);
  expect(result.stderr).toContain('timeout');
});

test('a refused connection is named as the reason', async () => {
  // `localhost` can stand for two addresses, and Node.js then reports an error without a message.
  const result = await run(`postgres://ada:${password}@localhost:${await unusedPort()}/roomtree`);
  expectShortFailure(result);
  expect(result.stderr).toMatch(/^The migration failed: .*ECONNREFUSED.*\(ECONNREFUSED\)\n$/);
});
