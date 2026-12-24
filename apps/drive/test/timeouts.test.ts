import { once } from 'node:events';
import { IncomingMessage } from 'node:http';
import { connect as connectSocket, Socket } from 'node:net';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { Storage } from '../src/storage.js';
import { receive } from '../src/transfer.js';
import { type TestDrive, testDrive } from './helpers.js';

const TIMEOUT = 400;
/** Takes the place of the storage for one request. */
let get: (() => Readable) | undefined;
let put: Storage['put'] | undefined;
let drive: TestDrive;
beforeAll(async () => {
  drive = await testDrive({
    idleMs: TIMEOUT,
    connectionTimeoutMs: 2 * TIMEOUT,
    wrap: (storage) => ({
      ...storage,
      get: async (...args) => (get ? get() : storage.get(...args)),
      put: (...args) => (put ?? storage.put)(...args),
    }),
  });
});
afterAll(() => drive.close());

async function announce(size: number) {
  const { room, as } = await drive.space({ ada: 'member' });
  const ada = as('ada');
  const { body } = await ada('POST', `/v1/rooms/${room}/files`, { name: 'x', size });
  return { room, ada, id: body.id as string };
}

/** Not `fetch`, which reads ahead and keeps connections. */
async function open(head: string) {
  const socket = connectSocket(drive.port, '127.0.0.1');
  socket.on('error', () => {});
  const closed = once(socket, 'close').then(() => 'closed');
  await once(socket, 'connect');
  socket.write(`${head} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n`);
  return { socket, closed };
}

async function download(size: number) {
  const { room, ada } = await announce(0);
  const { links } = await drive.upload(ada, room, Buffer.alloc(size));
  return open(`GET ${new URL(links.download).pathname}`);
}

test('a download ends when the storage stops in the middle', async () => {
  const body = new Readable({ read() {} });
  body.push('part');
  get = () => body;
  try {
    const { socket, closed } = await download(10);
    socket.on('data', () => {});
    socket.write('\r\n');
    expect(await Promise.race([closed, sleep(4_000, 'open')])).toBe('closed');
    // This also gives the connection to the storage back.
    await vi.waitFor(() => expect(body.destroyed).toBe(true));
  } finally {
    get = undefined;
  }
});

test('a download ends when its client stops reading', async () => {
  const size = 50_000_000;
  const chunk = Buffer.alloc(64 * 1024);
  const body = new Readable({
    read() {
      this.push(chunk);
    },
  });
  get = () => body;
  try {
    const { socket } = await download(size);
    socket.once('data', () => socket.pause());
    socket.write('\r\n');
    await once(socket, 'data');
    await vi.waitFor(() => expect(body.destroyed).toBe(true), 5_000);
    socket.destroy();
  } finally {
    get = undefined;
  }
});

test('a slow download that keeps moving is finished', async () => {
  const slow = async function* () {
    for (let sent = 0; sent < 10; sent += 1) {
      yield Buffer.from('x');
      await sleep(TIMEOUT / 2);
    }
  };
  get = () => Readable.from(slow(), { objectMode: false });
  try {
    const { socket, closed } = await download(10);
    let received = '';
    socket.on('data', (chunk) => {
      received += chunk;
    });
    socket.write('\r\n');
    await closed;
    expect(received).toMatch(/\r\n\r\nx{10}$/);
  } finally {
    get = undefined;
  }
});

test('a client that reads slowly gets everything', async () => {
  const size = 20_000_000;
  const { socket, closed } = await download(size);
  let received = 0;
  const start = performance.now();
  socket.on('data', (chunk) => {
    received += chunk.length;
    socket.pause();
    setTimeout(() => socket.resume(), 8);
  });
  socket.write('\r\n');
  await closed;
  expect(received).toBeGreaterThan(size);
  // Otherwise the client was not slow enough to show anything.
  expect(performance.now() - start).toBeGreaterThan(3 * TIMEOUT);
});

test('a slow upload that keeps moving is finished', async () => {
  const { ada, id } = await announce(10);
  const { authorization } = await ada.headers();
  const { socket, closed } = await open(`PUT /v1/files/${id}/content`);
  let received = '';
  socket.on('data', (chunk) => {
    received += chunk;
  });
  socket.write(`Authorization: ${authorization}\r\nContent-Length: 10\r\n\r\n`);
  for (let sent = 0; sent < 10; sent += 1) {
    socket.write('x');
    await sleep(TIMEOUT / 2);
  }
  await closed;
  expect(received).toMatch(/ 200 /);
});

test('an upload that the storage does not take in time is answered with 503', async () => {
  // The first is waiting for the confirmation, the second for the storage to read.
  for (const size of [100, 3_000_000]) {
    const { ada, id } = await announce(size);
    const aborted = vi.fn();
    put = async (_key, _size, _body, signal) => {
      await once(signal, 'abort');
      aborted();
      throw signal.reason;
    };
    try {
      expect(await drive.send(ada, id, Buffer.alloc(size))).toMatchObject({
        status: 503,
        body: { code: 'service_unavailable' },
      });
    } finally {
      put = undefined;
    }
    expect(aborted).toHaveBeenCalled();
    expect((await drive.send(ada, id, Buffer.alloc(size))).status).toBe(200);
  }
});

test('an upload ends after an hour, even while it is moving', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const request = new IncomingMessage(new Socket());
    const MINUTE = 60_000;
    let seen = 0;
    const store = async (body: Readable) => {
      for await (const chunk of body) seen += chunk.length;
    };
    const result = receive(request, 1_000, store).catch((error) => error);
    for (let half = 1; half < 120; half += 1) {
      request.push('x');
      await vi.advanceTimersByTimeAsync(MINUTE / 2);
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect([seen, request.destroyed]).toEqual([119, false]);
    request.push('x');
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    expect(request.destroyed).toBe(true);
    expect(await result).toMatchObject({ message: 'The client disconnected' });
  } finally {
    vi.useRealTimers();
  }
});
