import { connect, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { afterEach, expect, test } from 'vitest';
import { createTurns, LARGE_LISTS, LISTS, type TurnOptions } from '../src/turns.js';
import { SERVER_KEY, testApp } from './helpers.js';

const closing: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

const SERVER = 'server';
/** More than the system keeps for a client that does not read. */
const LARGE = 'x'.repeat(20 * 1024 * 1024);

async function lists(options: Partial<TurnOptions> = {}) {
  const turn = createTurns({
    ...{ atOnce: 3, perKey: 2, queue: 8, waitMs: 10_000, sendMs: 10_000 },
    server: { perKey: 2, queue: 4 },
    ...options,
  });
  let running = 0;
  const seen: string[] = [];
  let hold: Promise<void> | undefined;
  const routes: FastifyPluginAsyncZod = async (app) => {
    app.get('/v1/list', { config: { access: 'any' }, preHandler: turn }, async (request) => {
      seen.push(request.identity?.actor.userId ?? 'server');
      running += 1;
      await hold;
      running -= 1;
      return { text: request.headers['x-large'] ? LARGE : '' };
    });
  };
  const logs: string[] = [];
  const { app, db, issuer } = await testApp({
    routes,
    config: { logLevel: 'warn' },
    logStream: { write: (line) => logs.push(line) },
  });
  closing.push(async () => {
    await app.close();
    await db.$client.end();
  });
  const connections: Socket[] = [];
  let refused = 0;
  app.server.on('connection', (socket: Socket) => connections.push(socket));
  await app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = app.server.address() as { port: number };
  const headers = async (sub: string): Promise<Record<string, string>> => {
    if (sub === SERVER) return { 'x-roomtree-key': SERVER_KEY };
    const claims = { sub, name: sub, roomId: 'acme', role: 'member' };
    return { authorization: `Bearer ${await issuer.sign(claims)}` };
  };
  return {
    seen,
    logs,
    connections,
    running: () => running,
    /** Lets no list end until the returned function is called. */
    pause: () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      hold = promise;
      return resolve;
    },
    get: async (sub: string) => {
      const url = `http://127.0.0.1:${port}/v1/list`;
      const { status } = await fetch(url, { headers: await headers(sub) });
      if (status === 503) refused += 1;
      return status;
    },
    /** Waits for so many refusals. It takes less time than a request may wait for its place. */
    untilRefused: (count: number) => expect.poll(() => refused, { timeout: 5_000 }).toBe(count),
    inject: async (sub: string) =>
      (await app.inject({ url: '/v1/list', headers: await headers(sub) })).statusCode,
    /** Sends requests on one connection and reads nothing. */
    connectOnly: async (sub: string, { count = 1, large = true } = {}): Promise<Socket> => {
      const socket = connect(port, '127.0.0.1').on('error', () => {});
      socket.pause();
      closing.push(() => socket.destroy());
      const { authorization } = await headers(sub);
      const lines = [
        'GET /v1/list HTTP/1.1',
        'host: test',
        `authorization: ${authorization}`,
        ...(large ? ['x-large: 1'] : []),
      ];
      socket.write(`${lines.join('\r\n')}\r\n\r\n`.repeat(count));
      return socket;
    },
  };
}

test('one person has a few places, and waits while others go on', async () => {
  const { get, inject, pause, running, seen, untilRefused } = await lists();
  const goOn = pause();
  const greedy = Array.from({ length: 6 }, () => get('ada'));
  await expect.poll(running).toBe(2);
  // A quarter of the line and the places: the rest is refused at once.
  await untilRefused(2);
  const ben = get('ben');
  await expect.poll(running).toBe(3);
  expect(seen).toEqual(['ada', 'ada', 'ben']);
  goOn();
  expect(await ben).toBe(200);
  expect((await Promise.all(greedy)).toSorted()).toEqual([200, 200, 200, 200, 503, 503]);
  for (let round = 0; round < 5; round += 1) expect(await inject('ada')).toBe(200);
});

test('the server key has a line of its own, and leaves places for people', async () => {
  const { get, pause, running, seen, untilRefused } = await lists();
  const goOn = pause();
  // Two have places, four wait, and the rest is refused.
  const all = Array.from({ length: 8 }, () => get(SERVER));
  await expect.poll(running).toBe(2);
  await untilRefused(2);
  const ada = get('ada');
  await expect.poll(running).toBe(3);
  expect(seen).toEqual(['server', 'server', 'ada']);
  // As many people wait as without the server.
  const people = Array.from({ length: 8 }, (_, n) => get(`person${n}`));
  await sleep(100);
  goOn();
  expect(await ada).toBe(200);
  expect(await Promise.all(people)).toEqual(Array(8).fill(200));
  expect((await Promise.all(all)).toSorted()).toEqual([...Array(6).fill(200), 503, 503]);
});

test('a backend can load two hundred lists at once, and a person is not kept waiting', async () => {
  const { get, pause, running } = await lists(LISTS);
  const goOn = pause();
  const all = Array.from({ length: 200 }, () => get(SERVER));
  await expect.poll(running).toBe(20);
  const ada = get('ada');
  await expect.poll(running).toBe(21);
  goOn();
  expect(await ada).toBe(200);
  expect(new Set(await Promise.all(all))).toEqual(new Set([200]));
});

test('people who do not read large answers only delay the next person', async () => {
  // Five times faster than in a service.
  const { sendMs, waitMs, ...sizes } = LARGE_LISTS;
  const times = { sendMs: sendMs / 5, waitMs: waitMs / 5 };
  const { connectOnly, get, seen } = await lists({ ...sizes, ...times });
  const unread = Array.from({ length: LARGE_LISTS.atOnce }, (_, n) => `idle${n}`);
  for (const sub of unread) await connectOnly(sub);
  await expect.poll(() => seen.length).toBe(LARGE_LISTS.atOnce);
  // They ask again and again: these get their turn only after the others.
  for (const sub of unread) await connectOnly(sub);
  expect(await get('ada')).toBe(200);
  expect(await get('ben')).toBe(200);
});

test('refused lists are warnings, and many of them are few lines in the log', async () => {
  const { get, logs, pause, untilRefused } = await lists();
  const goOn = pause();
  const all = Array.from({ length: 54 }, () => get('ada'));
  await untilRefused(50);
  goOn();
  const answers = await Promise.all(all);
  expect(answers.filter((status) => status === 503)).toHaveLength(50);
  expect(logs.map((line) => JSON.parse(line))).toEqual([
    expect.objectContaining({ level: 40, msg: 'service_unavailable' }),
  ]);
});

test('an answer keeps its place until it is read, but not forever', async () => {
  const { connectOnly, connections, get, seen } = await lists({ sendMs: 3_000, waitMs: 200 });
  const sockets = [await connectOnly('ada'), await connectOnly('ada')];
  await expect.poll(() => seen.length).toBe(2);
  // Nobody has read what these two get, so it is still in memory.
  expect(await get('ada')).toBe(503);
  expect(await get('ben')).toBe(200);
  // The first two connections are those that do not read.
  const areCut = () => connections.slice(0, 2).every(({ destroyed }) => destroyed);
  await expect.poll(areCut, { timeout: 10_000 }).toBe(true);
  expect(await get('ada')).toBe(200);
  // The connections were cut in the middle of their answers.
  const read = async (socket: Socket) => {
    if (!socket.closed) await new Promise((resolve) => socket.once('close', resolve).resume());
    return socket.bytesRead;
  };
  for (const socket of sockets) expect(await read(socket)).toBeLessThan(LARGE.length);
});

test('who leaves gives the place back, also with several requests on one connection', async () => {
  const { connectOnly, get, pause, running } = await lists({ perKey: 3, atOnce: 3 });
  for (let round = 0; round < 3; round += 1) {
    const goOn = pause();
    const socket = await connectOnly('ada', { count: 3, large: false });
    await expect.poll(running).toBe(3);
    socket.destroy();
    await sleep(50);
    goOn();
    await expect.poll(running).toBe(0);
  }
  expect(await Promise.all([get('ada'), get('ada'), get('ada')])).toEqual([200, 200, 200]);
});

test('who waits for a second place gives the first one back', async () => {
  const server = { perKey: 1, queue: 1 };
  const sizes = { queue: 8, waitMs: 10_000, sendMs: 10_000, server };
  const small = createTurns({ ...sizes, atOnce: 2, perKey: 1 });
  const large = createTurns({ ...sizes, atOnce: 1, perKey: 1 });
  const { promise: hold, resolve: goOn } = Promise.withResolvers<void>();
  const running: string[] = [];
  const routes: FastifyPluginAsyncZod = async (app) => {
    const options = { config: { access: 'any' as const }, preHandler: small };
    app.get('/v1/small', options, async () => ({}));
    app.get('/v1/large', options, async (request, reply) => {
      await large(request, reply);
      running.push(request.id);
      await hold;
      return {};
    });
  };
  const { app, db, as } = await testApp({ routes });
  closing.push(async () => {
    await app.close();
    await db.$client.end();
  });
  const get = async (sub: string, url: string) =>
    (await as({ sub, name: sub, roomId: 'acme', role: 'member' }, 'GET', url)).status;
  const all = ['ada', 'ben', 'cleo', 'dan'].map((sub) => get(sub, '/v1/large'));
  await expect.poll(() => running.length).toBe(1);
  await sleep(50);
  // Three wait for the only large place, and the small ones are free.
  expect(await get('eve', '/v1/small')).toBe(200);
  expect(await get('ada', '/v1/small')).toBe(200);
  goOn();
  expect(await Promise.all(all)).toEqual([200, 200, 200, 200]);
});

test('a connection that stays open keeps nothing of its earlier requests', async () => {
  const { connections, get } = await lists();
  expect(await get('ada')).toBe(200);
  const listeners = () => connections.map((socket) => socket.listenerCount('close'));
  const before = listeners();
  for (let round = 0; round < 5; round += 1) expect(await get('ada')).toBe(200);
  await expect.poll(listeners).toEqual(before);
});

test('no work is done for somebody who left while waiting', async () => {
  const { connectOnly, connections, get, pause, running, seen } = await lists();
  const goOn = pause();
  const first = [get('ada'), get('ada')];
  await expect.poll(running).toBe(2);
  const before = connections.length;
  const socket = await connectOnly('ada');
  await expect.poll(() => connections[before]?.bytesRead ?? 0).toBeGreaterThan(0);
  await sleep(50);
  socket.destroy();
  await expect.poll(() => connections[before]?.destroyed).toBe(true);
  goOn();
  expect(await Promise.all(first)).toEqual([200, 200]);
  expect(await get('ada')).toBe(200);
  expect(seen).toEqual(['ada', 'ada', 'ada']);
});
