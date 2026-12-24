import type { Socket } from 'node:net';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { LiveOptions } from '../src/live/options.js';
import { type TestChat, testChat } from './helpers.js';
import { connectLive, type LiveClient } from './live-client.js';

let chat: TestChat;
const clients: LiveClient[] = [];
beforeEach(async () => {
  chat = await testChat();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { ws } of clients.splice(0)) ws.terminate();
  await chat.close();
});

async function connect({ baseUrl }: { baseUrl: string }, token?: string) {
  const client = await connectLive(baseUrl);
  clients.push(client);
  if (token) await client.authenticate(token);
  return client;
}
const replica = (live: Partial<LiveOptions>) => chat.replica({ live });
const busy = { code: 1013, reason: 'service_unavailable' };

test('a connection without a first message ends, and makes room for others', async () => {
  const one = await replica({ authenticateMs: 300, maxSilent: 2 });
  const { token } = await chat.space({ ada: 'member' });
  const ada = await connect(one, await token('ada'));
  const silent = [await connect(one), await connect(one), await connect(one)];
  expect(await silent[0]?.closed).toEqual(busy);
  const late = { code: 4401, reason: 'credentials_required' };
  expect(await silent[1]?.closed).toEqual(late);
  expect(await silent[2]?.closed).toEqual(late);
  await ada.settle();
});

test('a person has a number of connections, and so has the service', async () => {
  const one = await replica({ maxPerPerson: 2, maxConnections: 4 });
  const { token } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [await token('ada'), await token('ben')];
  const first = await connect(one, ada);
  await connect(one, ada);
  const third = await connect(one);
  third.send({ type: 'authenticate', token: ada });
  expect(await third.closed).toEqual(busy);
  await connect(one, ben);
  await connect(one, ben);
  expect(await (await connect(one)).closed).toEqual(busy);
  first.ws.close();
  await first.closed;
  await connect(one, ada);
});

test('a client that does not answer pings is disconnected, and others stay', async () => {
  const one = await replica({ pingMs: 200 });
  const { token } = await chat.space({ ada: 'member' });
  const [quiet, gone] = [
    await connect(one, await token('ada')),
    await connect(one, await token('ada')),
  ];
  gone.ws.pause();
  let pings = 0;
  quiet.ws.on('ping', () => {
    pings += 1;
  });
  await expect.poll(() => pings, { timeout: 10_000 }).toBeGreaterThan(4);
  gone.ws.resume();
  expect((await gone.closed).code).toBe(1006);
  await quiet.settle();
});

test('the time limit for idle connections of the service does not apply', async () => {
  const sockets: Socket[] = [];
  chat.http.on('connection', (socket) => sockets.push(socket));
  await connect(chat);
  expect(chat.http.timeout).toBeGreaterThan(0);
  expect(sockets.map(({ timeout }) => timeout)).toEqual([0]);
});

/** Text that is as long in JSON as possible. */
const LONG = String.fromCharCode(1).repeat(10_000);

test('a client that does not read is disconnected, and the others get everything', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'member' });
  const [slow, fast] = [
    await connect(chat, await token('ben')),
    await connect(chat, await token('ben')),
  ];
  await Promise.all([slow.open(room), fast.open(room)]);
  slow.ws.pause();
  let sent = 0;
  while (!chat.logs.some((line) => line.includes('4408'))) {
    expect(sent).toBeLessThan(500);
    await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: LONG });
    sent += 1;
  }
  slow.ws.resume();
  expect(await slow.closed).toEqual({ code: 4408, reason: 'too_slow' });
  await fast.until('change', sent);
  expect(slow.all('change').length).toBeLessThan(sent);
});

test('much less may wait for each when much waits for all', async () => {
  const one = await replica({ maxTotalBytes: 0, reducedWaitingBytes: 70_000 });
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'member' });
  const slow = await connect(one, await token('ben'));
  await slow.open(room);
  slow.ws.pause();
  while (!one.logs.some((line) => line.includes('4408'))) {
    await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: LONG });
  }
  slow.ws.resume();
  expect((await slow.closed).code).toBe(4408);
});

test('a client that sends pings and never reads is disconnected', async () => {
  const { token } = await chat.space({ ada: 'member' });
  const ada = await connect(chat, await token('ada'));
  ada.ws.pause();
  const data = Buffer.alloc(125);
  const timer = setInterval(() => {
    for (let i = 0; i < 1_000; i++) ada.ws.ping(data);
  }, 5);
  try {
    await expect
      .poll(() => chat.logs.some((line) => line.includes('4408')), { timeout: 20_000 })
      .toBe(true);
  } finally {
    clearInterval(timer);
  }
});

test('more messages at once than the service reads are all handled', async () => {
  const { room, token } = await chat.space({ ada: 'member' });
  const ada = await connect(chat, await token('ada'));
  for (let i = 0; i < 1_000; i++) ada.send({ type: i % 2 ? 'close' : 'open', roomId: room });
  await ada.until('opened', 500);
});

test('closing tells every client, and does not wait for one that is silent', async () => {
  const one = await replica({ stopMs: 300 });
  const { room, token } = await chat.space({ ada: 'member' });
  const [ada, silent, waiting] = [
    await connect(one, await token('ada')),
    await connect(one, await token('ada')),
    await connect(one),
  ];
  await ada.open(room);
  silent.ws.pause();
  const start = Date.now();
  await one.close();
  expect(Date.now() - start).toBeLessThan(3_000);
  const restarting = { code: 1012, reason: 'restarting' };
  expect(await ada.closed).toEqual(restarting);
  expect(await waiting.closed).toEqual(restarting);
});

test('closing waits for work with the databases that is on its way', async () => {
  const one = await replica({ stopMs: 100 });
  const { room, as, token } = await chat.space({ ada: 'member' });
  const ada = await connect(one, await token('ada'));
  await ada.open(room);
  const { promise, resolve } = Promise.withResolvers<void>();
  const query = one.own.$client.query.bind(one.own.$client) as (
    ...a: unknown[]
  ) => Promise<unknown>;
  const spy = vi.spyOn(one.own.$client, 'query').mockImplementation((async (...a: unknown[]) => {
    await promise;
    return query(...a);
  }) as never);
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  await expect.poll(() => spy.mock.calls.length).toBeGreaterThan(0);
  let isClosed = false;
  const closing = one.close().then(() => {
    isClosed = true;
  });
  await ada.closed;
  expect(isClosed).toBe(false);
  resolve();
  await closing;
  expect(one.logs.filter((line) => /"level":[56]0/.test(line))).toEqual([]);
});

test('after a failure, the clients of a room are told to ask for what they missed', async () => {
  const one = await replica({ retryMs: [50, 100], countMs: 20 });
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'member' });
  await as('ada')('PUT', `/v1/rooms/${room}/follow`);
  const ada = await connect(one, await token('ada'));
  await ada.open(room);
  const spy = vi
    .spyOn(one.own.$client, 'query')
    .mockImplementation((async () => Promise.reject(new Error('The database is gone'))) as never);
  await as('ben')('POST', `/v1/rooms/${room}/messages`, { text: 'missed' });
  ada.send({ type: 'open', roomId: '019b0000-0000-7000-8000-000000000000' });
  await expect.poll(() => spy.mock.calls.length).toBeGreaterThan(5);
  expect(ada.all('change')).toEqual([]);
  expect(ada.all('refused')).toEqual([]);
  spy.mockRestore();
  expect(await ada.until('resync')).toEqual({ type: 'resync', roomId: room });
  await ada.until('refused');
  expect(await ada.until('unread')).toMatchObject({ unreadCount: 1 });
  await as('ben')('POST', `/v1/rooms/${room}/messages`, { text: 'next' });
  expect(await ada.until('change')).toMatchObject({ number: 2 });
  expect(one.logs.filter((line) => line.includes('Could not deliver'))).toHaveLength(1);
});

test('after the connection for notices was lost, every client is told', async () => {
  const { room, as, token } = await chat.space({ ada: 'member' });
  const ada = await connect(chat, await token('ada'));
  await ada.open(room);
  await chat.db.$client.query(
    `select pg_terminate_backend(pid) from pg_stat_activity
     where datname = current_database() and query ilike 'listen%'`,
  );
  expect(await ada.until('resync')).toEqual({ type: 'resync', roomId: null });
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  expect(await ada.until('change')).toMatchObject({ number: 1 });
});

test('with too many changes at once, the clients ask for them instead', async () => {
  const one = await replica({ maxChanges: 3, changesPerTurn: 1 });
  const { room, as, token } = await chat.space({ ada: 'member' });
  const ada = await connect(one, await token('ada'));
  await ada.open(room);
  const { promise, resolve } = Promise.withResolvers<void>();
  const query = one.own.$client.query.bind(one.own.$client) as (
    ...a: unknown[]
  ) => Promise<unknown>;
  const spy = vi.spyOn(one.own.$client, 'query').mockImplementation((async (...a: unknown[]) => {
    await promise;
    return query(...a);
  }) as never);
  for (let i = 0; i < 6; i++) {
    await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  }
  await expect.poll(() => spy.mock.calls.length).toBeGreaterThan(0);
  resolve();
  await ada.until('resync');
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'last' });
  await expect.poll(() => ada.all('change').at(-1)?.number).toBe(7);
});

test('changes that are too large for one turn arrive in the next one', async () => {
  const { room, as, token } = await chat.space({ ada: 'member' });
  const ada = await connect(chat, await token('ada'));
  await ada.open(room);
  await Promise.all(
    Array.from({ length: 40 }, () =>
      as('ada')('POST', `/v1/rooms/${room}/messages`, {
        text: LONG,
        metadata: { a: 'x'.repeat(16_000) },
      }),
    ),
  );
  await ada.until('change', 40);
  expect(ada.all('change').map(({ number }) => number)).toEqual(
    Array.from({ length: 40 }, (_, i) => i + 1),
  );
  expect(ada.all('resync')).toEqual([]);
});
