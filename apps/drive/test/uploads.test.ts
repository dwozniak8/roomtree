import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { connect as connectSocket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { HttpError } from '@roomtree/service-kit';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { cleanUp } from '../src/cleanup.js';
import type { Storage } from '../src/storage.js';
import {
  driveEnvironment,
  type Response,
  recording,
  sha256,
  type TestDrive,
  testDrive,
} from './helpers.js';

const keys = new Set<string>();
/** Called after the storage has confirmed an object, before drive finishes the upload. */
let afterPut: (() => Promise<unknown>) | undefined;
let storageDown = false;

let drive: TestDrive;
beforeAll(async () => {
  const wrap = (storage: Storage): Storage => {
    const recorded = recording(keys)(storage);
    return {
      ...recorded,
      put: async (...args) => {
        if (storageDown) {
          // It fails in the middle of the content.
          await once(args[2], 'readable');
          throw new HttpError('service_unavailable');
        }
        await recorded.put(...args);
        await afterPut?.();
      },
    };
  };
  drive = await testDrive({ wrap, idleMs: 300 });
});
afterAll(() => drive.close());

/** Nothing but the content of the files is left, whatever happened before. */
async function expectConsistent() {
  const { expected, rows, stored, wrongUsage } = await drive.check(keys);
  expect(rows).toEqual(expected);
  expect(stored).toEqual(expected);
  expect(wrongUsage).toEqual([]);
}

async function announce(size: number, input: object = {}) {
  const { id: space, room, as } = await drive.space({ ada: 'member' });
  const ada = as('ada');
  const { body } = await ada('POST', `/v1/rooms/${room}/files`, { name: 'x', size, ...input });
  return { space, room, ada, id: body.id as string, folder: body.folderId as string };
}

type Person = Awaited<ReturnType<typeof announce>>['ada'];

/** Sends a request by hand, to do what an HTTP client would not. */
async function rawPut(who: Person, id: string, headers: string, body: string | Buffer) {
  const { authorization } = await who.headers();
  const socket = connectSocket(drive.port, '127.0.0.1');
  await once(socket, 'connect');
  let received = '';
  socket.on('data', (chunk) => {
    received += chunk;
  });
  socket.on('error', () => {});
  socket.write(
    `PUT /v1/files/${id}/content HTTP/1.1\r\nHost: x\r\nAuthorization: ${authorization}\r\n${headers}\r\n\r\n`,
  );
  socket.write(body);
  return { socket, closed: once(socket, 'close').then(() => received), received: () => received };
}

const stateOf = async (id: string) => {
  const { rows } = await drive.db.execute(
    sql`select object_id, uploaded_at from files where id = ${id}`,
  );
  return rows[0];
};

test('content of any type is stored, also without a length', async () => {
  const { ada, id } = await announce(11);
  const stream = new Blob(['hello', ' world']).stream();
  const sent = await drive.send(ada, id, stream, {
    duplex: 'half',
    headers: { 'content-type': 'application/json' },
  } as RequestInit);
  expect(sent).toMatchObject({ status: 200, body: { sha256: sha256('hello world') } });
  const empty = await announce(0);
  expect((await drive.send(empty.ada, empty.id, '')).body.sha256).toBe(sha256(''));
  await expectConsistent();
});

test('content of the wrong length is refused, and the right one can follow', async () => {
  const { ada, id } = await announce(5);
  for (const content of ['shrt', 'longer', '']) {
    expect(await drive.send(ada, id, content)).toMatchObject({
      status: 422,
      body: { code: 'size_mismatch' },
    });
  }
  // Without a length, drive notices only while reading. It stops at the first excess byte.
  const long = await rawPut(ada, id, 'Transfer-Encoding: chunked', '6\r\nlonger\r\n');
  expect(await long.closed).toMatch(/ 422 .*size_mismatch/s);
  const short = await rawPut(ada, id, 'Transfer-Encoding: chunked', '4\r\nshrt\r\n0\r\n\r\n');
  expect(await short.closed).toMatch(/ 422 .*size_mismatch/s);
  expect((await drive.send(ada, id, 'right')).status).toBe(200);
  await expectConsistent();
});

test('content is compared with the announced checksum', async () => {
  const { ada, id } = await announce(5, { sha256: sha256('right').toUpperCase() });
  expect(await drive.send(ada, id, 'wrong')).toMatchObject({
    status: 422,
    body: { code: 'checksum_mismatch' },
  });
  expect(await stateOf(id)).toEqual({ object_id: null, uploaded_at: null });
  expect((await drive.send(ada, id, 'right')).status).toBe(200);
  await expectConsistent();
});

test('an interrupted upload stores nothing, is no error, and can be repeated', async () => {
  const { ada, id } = await announce(1_000_000);
  drive.logs.length = 0;
  const { socket } = await rawPut(ada, id, 'Content-Length: 1000000', Buffer.alloc(300_000));
  await sleep(100);
  socket.destroy();
  await vi.waitFor(() => expect(drive.logs.join('')).toContain('upload_interrupted'));
  expect(drive.logs.join('')).not.toMatch(/"level":[56]0/);
  expect(await stateOf(id)).toEqual({ object_id: null, uploaded_at: null });
  expect((await drive.send(ada, id, Buffer.alloc(1_000_000))).status).toBe(200);
  await expectConsistent();
});

test('an upload that stops moving is ended', async () => {
  const { ada, id } = await announce(100);
  drive.logs.length = 0;
  const { closed } = await rawPut(ada, id, 'Content-Length: 100', 'only this');
  expect(await closed).toBe('');
  expect(drive.logs.join('')).toContain('upload_interrupted');
  expect((await drive.send(ada, id, 'x'.repeat(100))).status).toBe(200);
  await expectConsistent();
});

test('while the storage is down, the answer is 503 and the connection stays usable', async () => {
  const { ada, id } = await announce(3_000_000);
  const content = Buffer.alloc(3_000_000);
  storageDown = true;
  try {
    expect(await drive.send(ada, id, content)).toMatchObject({
      status: 503,
      body: { code: 'service_unavailable' },
    });
    // A browser reads the answer only after it has sent everything.
    const next = 'GET /health/live HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n';
    const { closed } = await rawPut(
      ada,
      id,
      'Content-Length: 3000000',
      Buffer.concat([content, Buffer.from(next)]),
    );
    expect(await closed).toMatch(/ 503 .*service_unavailable.* 200 .*{"status":"ok"}/s);
  } finally {
    storageDown = false;
  }
  expect((await drive.send(ada, id, content)).status).toBe(200);
  await expectConsistent();
});

test('of two uploads at once, the first to finish wins', async () => {
  const { ada, id } = await announce(5);
  // Neither upload is finished before the storage has confirmed both.
  let waiting = 2;
  let release = () => {};
  const both = new Promise<void>((resolve) => {
    release = resolve;
  });
  afterPut = async () => {
    waiting -= 1;
    if (!waiting) release();
    await both;
  };
  const responses = await Promise.all([drive.send(ada, id, 'aaaaa'), drive.send(ada, id, 'bbbbb')]);
  afterPut = undefined;
  const [won, lost] = responses.sort((a, b) => a.status - b.status);
  expect(won?.status).toBe(200);
  expect(lost).toMatchObject({ status: 409, body: { code: 'file_already_uploaded' } });
  // The answer after a lost response, which a client treats as success.
  expect(await drive.send(ada, id, 'aaaaa')).toMatchObject({ status: 409 });
  expect((await ada('GET', `/v1/files/${id}`)).body.sha256).toBe(won?.body.sha256);
  await expectConsistent();
});

test('two uploads that finish at the same moment cannot both win', async () => {
  for (let round = 0; round < 5; round += 1) {
    const { ada, id } = await announce(5);
    let sent: Promise<Response[]> | undefined;
    await drive.db.transaction(async (tx) => {
      // Holds both uploads at the row of the file. Without a lock of their own, both have by then
      // seen a file without content.
      await tx.execute(sql`select id from files where id = ${id} for update`);
      sent = Promise.all([drive.send(ada, id, 'aaaaa'), drive.send(ada, id, 'bbbbb')]);
      await vi.waitFor(async () => {
        const { rows } = await drive.db.execute(sql`
          select pid from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`);
        expect(rows).toHaveLength(2);
      }, 5_000);
    });
    const statuses = (await sent)?.map(({ status }) => status).sort();
    expect(statuses).toEqual([200, 409]);
  }
  await expectConsistent();
});

test('the cleanup leaves an object alone for two hours, longer than an upload can take', async () => {
  const { ada, id } = await announce(5);
  let row: unknown;
  afterPut = async () => {
    const { rows } = await drive.db.execute(sql`
      select delete_after > now() + interval '119 minutes' as late,
        delete_after <= now() + interval '2 hours' as limited
      from objects where delete_after > now() order by id desc limit 1`);
    row = rows[0];
    await cleanUp(drive.db, drive.storage, new AbortController().signal);
  };
  try {
    expect((await drive.send(ada, id, 'hello')).status).toBe(200);
  } finally {
    afterPut = undefined;
  }
  expect(row).toEqual({ late: true, limited: true });
  await expectConsistent();
});

test.each([
  ['the role is removed', 404, 'DELETE', (at: At) => `/v1/rooms/${at.space}/members/ada`],
  ['its folder is deleted', 404, 'DELETE', (at: At) => `/v1/folders/${at.folder}`],
  ['the file is deleted', 404, 'DELETE', (at: At) => `/v1/files/${at.id}`],
  ['the room is deleted', 404, 'DELETE', (at: At) => `/v1/rooms/${at.room}`],
  ['the user is deleted', 404, 'DELETE', () => '/v1/users/ada'],
  ['the user is disabled', 404, 'PUT', () => '/v1/users/ada'],
  ['the uploader becomes a viewer', 403, 'PUT', (at: At) => `/v1/rooms/${at.space}/members/ada`],
] as const)('%s during the upload', async (_name, status, method, url) => {
  const at = await announce(5, { folderPath: ['a', 'b'] });
  const body = url(at).includes('members') ? { role: 'viewer' } : { name: 'Ada', disabled: true };
  afterPut = () => drive.server(method, url(at), method === 'PUT' ? body : undefined);
  try {
    expect(await drive.send(at.ada, at.id, 'hello')).toMatchObject({
      status,
      body: { code: status === 404 ? 'file_not_found' : 'insufficient_role' },
    });
  } finally {
    afterPut = undefined;
    await drive.server('PUT', '/v1/users/ada', { name: 'ada', disabled: false });
  }
  await drive.handleEvents();
  await expectConsistent();
});
interface At {
  space: string;
  room: string;
  id: string;
  folder: string;
}

test('a file that is moved during its upload arrives in its new folder', async () => {
  const { room, ada, id, folder } = await announce(5, { folderPath: ['a', 'b'] });
  const other = (await ada('POST', `/v1/rooms/${room}/folders`, { name: 'new' })).body.id;
  afterPut = async () => {
    expect((await ada('PATCH', `/v1/files/${id}`, { folderId: other })).status).toBe(200);
    expect((await ada('DELETE', `/v1/folders/${folder}`)).status).toBe(204);
  };
  try {
    expect(await drive.send(ada, id, 'hello')).toMatchObject({
      status: 200,
      body: { folderId: other },
    });
  } finally {
    afterPut = undefined;
  }
  await expectConsistent();
});

test('uploads to a room that is being deleted leave nothing behind', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  const ada = as('ada');
  const uploads = Array.from({ length: 20 }, async (_, index) => {
    await sleep(index * 5);
    const { status, body } = await ada('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 1 });
    return status === 201 ? (await drive.send(ada, body.id, 'x')).status : status;
  });
  await sleep(40);
  await drive.server('DELETE', `/v1/rooms/${room}`);
  await drive.handleEvents();
  const statuses = new Set(await Promise.all(uploads));
  expect([...statuses].every((status) => status === 200 || status === 404)).toBe(true);
  expect(statuses).toContain(404);
  const { rows } = await drive.db.execute(sql`select id from files where room_id = ${room}`);
  expect(rows).toEqual([]);
  await expectConsistent();
});

test('the cleanup cannot take an object while its upload is being finished', async () => {
  const { ada, id } = await announce(5);
  // As if the upload had taken longer than the two hours that its object has.
  afterPut = drive.cleanAll;
  try {
    expect((await drive.send(ada, id, 'hello')).status).toBe(503);
  } finally {
    afterPut = undefined;
  }
  expect(await stateOf(id)).toEqual({ object_id: null, uploaded_at: null });
  expect((await drive.send(ada, id, 'hello')).status).toBe(200);
  await expectConsistent();
});

test('a killed replica leaves nothing that the cleanup does not find', async ({ signal }) => {
  const { variables, core, db, issuer } = await driveEnvironment();
  const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  let child: ChildProcess | undefined;
  try {
    // The root `pnpm test` builds dist first.
    child = spawn(process.execPath, [main], {
      env: { ...variables, PORT: '0' },
      // If it inherited an output, a server that outlives a cancelled run would keep Vitest waiting.
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
      killSignal: 'SIGKILL',
    });
    child.on('error', () => {});
    let output = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('data', (chunk) => {
        output += chunk;
      });
    }
    const port = await vi.waitFor(
      () => {
        const found = output.match(/listening at http:\/\/[^:]+:(\d+)/i)?.[1];
        if (!found) throw new Error(output);
        return Number(found);
      },
      { timeout: 10_000 },
    );
    const token = await issuer.sign({ role: 'member' });
    const headers = { authorization: `Bearer ${token}` };
    const origin = `http://127.0.0.1:${port}`;
    const me = await fetch(`${origin}/v1/me`, { headers });
    const { room } = (await me.json()) as { room: { id: string } };
    const announced = await fetch(`${origin}/v1/rooms/${room.id}/files`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'x', size: 1_000_000 }),
    });
    const { id } = (await announced.json()) as { id: string };
    const socket = connectSocket(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.write(
      `PUT /v1/files/${id}/content HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Length: 1000000\r\n\r\n`,
    );
    socket.write(Buffer.alloc(300_000));
    const objects = () => db.execute(sql`select id, delete_after > now() as waits from objects`);
    await vi.waitFor(async () => expect((await objects()).rows).toHaveLength(1));
    child.kill('SIGKILL');
    await once(child, 'exit');
    expect((await objects()).rows).toMatchObject([{ waits: true }]);
    const { rows } = await db.execute(sql`select uploaded_at from files`);
    expect(rows).toEqual([{ uploaded_at: null }]);
  } finally {
    child?.kill('SIGKILL');
    await Promise.all([core.$client.end(), db.$client.end()]);
  }
});
