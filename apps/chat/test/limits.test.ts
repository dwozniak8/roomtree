import { randomBytes } from 'node:crypto';
import { connect as connectTcp, type Socket } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { LiveOptions } from '../src/live/options.js';
import { type TestChat, testChat } from './helpers.js';
import { connectLive, type LiveClient } from './live-client.js';

let chat: TestChat;
const clients: LiveClient[] = [];
const sockets: Socket[] = [];
beforeEach(async () => {
  chat = await testChat();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { ws } of clients.splice(0)) ws.terminate();
  for (const socket of sockets.splice(0)) socket.destroy();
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
  const { token } = await chat.space({ ada: 'member' });
  const patient = await replica({ authenticateMs: 600_000, maxSilent: 2 });
  const silent = [await connect(patient), await connect(patient), await connect(patient)];
  expect(await silent[0]?.closed).toEqual(busy);
  // The others are still there.
  for (const client of silent.slice(1)) await client.authenticate(await token('ada'));

  const one = await replica({ authenticateMs: 3_000 });
  const ada = await connect(one, await token('ada'));
  const late = { code: 4401, reason: 'credentials_required' };
  expect(await (await connect(one)).closed).toEqual(late);
  await ada.settle();
});

test('a person has a number of connections, and so has the service', async () => {
  const one = await replica({ maxPerPerson: 2, maxConnections: 4 });
  const { token } = await chat.space({ ada: 'member', ben: 'member', eve: 'member' });
  const [ada, ben, eve] = [await token('ada'), await token('ben'), await token('eve')];
  const first = await connect(one, ada);
  await connect(one, ada);
  const third = await connect(one);
  third.send({ type: 'authenticate', token: ada });
  expect(await third.closed).toEqual(busy);
  await connect(one, ben);
  await connect(one, ben);
  const fifth = await connect(one);
  fifth.send({ type: 'authenticate', token: eve });
  expect(await fifth.closed).toEqual(busy);
  first.ws.close();
  await first.closed;
  await connect(one, eve);
});

/** A connection that sends what it is told and answers nothing, not even the end. */
async function stubborn({ port }: { port: number }, text?: string) {
  const socket = connectTcp({ port, host: '127.0.0.1', allowHalfOpen: true });
  sockets.push(socket);
  socket.on('error', () => {});
  const key = randomBytes(16).toString('base64');
  const lines = ['GET /v1/live HTTP/1.1', 'host: x', 'connection: Upgrade', 'upgrade: websocket'];
  lines.push('sec-websocket-version: 13', `sec-websocket-key: ${key}`, '', '');
  socket.write(lines.join('\r\n'));
  await new Promise((resolve) => socket.once('data', resolve));
  if (text !== undefined) {
    const [mask, data] = [randomBytes(4), Buffer.from(text)];
    const masked = data.map((byte, i) => byte ^ (mask[i % 4] as number));
    socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | data.length]), mask, masked]));
  }
}

/** Waits until the service has closed all of its connections but these. */
const untilLeft = ({ http }: { http: TestChat['http'] }, count: number) =>
  expect
    .poll(() => new Promise((resolve) => http.getConnections((_, left) => resolve(left))), {
      timeout: 25_000,
    })
    .toBe(count);

test('connections without a valid token keep nobody out, and are gone soon', async () => {
  const one = await replica({ maxConnections: 2, maxStrangers: 5, strangerCloseMs: 2_000 });
  const { token } = await chat.space({ ada: 'member' });
  const refused = ['{}', '{"type":"authenticate","token":"x"}'];
  const start = Date.now();
  for (let i = 0; i < 20; i++) await stubborn(one, refused[i % refused.length]);
  const ada = await connect(one, await token('ada'));
  await untilLeft(one, 1);
  // The library alone would wait for 10 seconds.
  expect(Date.now() - start).toBeLessThan(8_000);
  await ada.settle();
});

test('a stranger whose message the library refuses is gone soon too', async () => {
  const one = await replica({ maxMessageBytes: 50, strangerCloseMs: 500 });
  const start = Date.now();
  await stubborn(one, 'x'.repeat(100));
  await untilLeft(one, 0);
  expect(Date.now() - start).toBeLessThan(8_000);
});

test('strangers who say nothing do not keep others out either', async () => {
  const one = await replica({ maxStrangers: 5, maxSilent: 3, authenticateMs: 600_000 });
  const { token } = await chat.space({ ada: 'member' });
  for (let i = 0; i < 20; i++) await stubborn(one);
  await (await connect(one, await token('ada'))).settle();
});

test('when strangers with a token wait for the database, the next ones are refused', async () => {
  const one = await replica({ maxStrangers: 3 });
  const { token } = await chat.space({ ada: 'member', ben: 'member' });
  // One that is gone already makes no room later.
  const gone = await connect(one);
  gone.send({ type: 'authenticate', token: 'x' });
  await gone.closed;
  await untilLeft(one, 0);
  const lock = await chat.core.$client.connect();
  await lock.query('begin; lock table users');
  const waiting = [await connect(one), await connect(one), await connect(one)];
  try {
    for (const client of waiting) client.send({ type: 'authenticate', token: await token('ada') });
    expect(await (await connect(one)).closed).toEqual(busy);
  } finally {
    await lock.query('rollback');
    lock.release();
  }
  for (const client of waiting) await client.until('authenticated');
  await connect(one, await token('ben'));
});

test('connections of one person that end slowly still count', async () => {
  const one = await replica({ maxPerPerson: 1, closeMs: 60_000 });
  const { token } = await chat.space({ ada: 'member', ben: 'member' });
  const ada = await connect(one, await token('ada'));
  ada.ws.pause();
  ada.ws.send('no JSON');
  await expect.poll(() => one.logs.some((line) => line.includes('4400'))).toBe(true);
  const next = await connect(one);
  next.send({ type: 'authenticate', token: await token('ada') });
  expect(await next.closed).toEqual(busy);
  await connect(one, await token('ben'));
  ada.ws.terminate();
  await ada.closed;
  await connect(one, await token('ada'));
});

test('a client that does not answer pings is disconnected, and others stay', async () => {
  const one = await replica({ pingMs: 1_500 });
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
  await expect.poll(() => pings).toBeGreaterThan(2);
  gone.ws.resume();
  expect((await gone.closed).code).toBe(1006);
  await quiet.settle();
});

test('the time limit for idle connections of the service does not apply', async () => {
  const accepted: Socket[] = [];
  chat.http.on('connection', (socket) => accepted.push(socket));
  await connect(chat);
  expect(chat.http.timeout).toBeGreaterThan(0);
  expect(accepted.map(({ timeout }) => timeout)).toEqual([0]);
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
    const { status } = await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: LONG });
    expect(status).toBe(201);
    sent += 1;
  }
  slow.ws.resume();
  expect(await slow.closed).toEqual({ code: 4408, reason: 'too_slow' });
  await fast.until('change', sent);
  expect(slow.all('change').length).toBeLessThan(sent);
});

test('much less may wait for each when much waits for all', async () => {
  const one = await replica({
    ...{ maxTotalBytes: 0, reducedWaitingBytes: 70_000, maxWaitingBytes: 1024 ** 3 },
  });
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'member' });
  const slow = await connect(one, await token('ben'));
  await slow.open(room);
  slow.ws.pause();
  for (let sent = 0; !one.logs.some((line) => line.includes('4408')); sent++) {
    expect(sent).toBeLessThan(500);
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
  const one = await replica({ stopMs: 1_000 });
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
  // Without the shorter limit for a service that stops, it would take 10 seconds.
  expect(Date.now() - start).toBeLessThan(8_000);
  const restarting = { code: 1012, reason: 'restarting' };
  expect(await ada.closed).toEqual(restarting);
  expect(await waiting.closed).toEqual(restarting);
});

/** Holds every query of one replica to its own database until the returned function is called. */
function hold(one: { own: TestChat['db'] }) {
  const pool = one.own.$client;
  const query = pool.query.bind(pool) as (...parameters: unknown[]) => Promise<unknown>;
  const { promise, resolve } = Promise.withResolvers<void>();
  const spy = vi.spyOn(pool, 'query').mockImplementation((async (...parameters: unknown[]) => {
    await promise;
    return query(...parameters);
  }) as never);
  return { release: resolve, count: () => spy.mock.calls.length };
}

test.each(['a change', 'unread counts'])('closing waits for %s on its way', async (kind) => {
  const one = await replica({ stopMs: 100, countMs: 600_000 });
  const { room, as, token } = await chat.space({ ada: 'member' });
  const send = () => as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  const ada = await connect(one, await token('ada'));
  if (kind === 'a change') {
    // The next counts are not due for a long time.
    await as('ada')('PUT', `/v1/rooms/${room}/follow`);
    await send();
    await ada.until('unread', 2);
    await ada.open(room);
  }
  const held = hold(one);
  await send();
  await expect.poll(held.count).toBe(1);
  let isClosed = false;
  const closing = one.close().then(() => {
    isClosed = true;
  });
  await ada.closed;
  await sleep(200);
  expect(isClosed).toBe(false);
  held.release();
  await closing;
  expect(one.logs.filter((line) => /"level":[56]0/.test(line))).toEqual([]);
});

test('a connection that ends while it opens a room leaves nothing behind', async () => {
  const one = await replica({ countMs: 600_000 });
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [
    await connect(one, await token('ada')),
    await connect(one, await token('ben')),
  ];
  const send = () => as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  await as('ben')('PUT', `/v1/rooms/${room}/follow`);
  await send();
  await ben.until('unread', 2);
  const held = hold(one);
  ada.send({ type: 'open', roomId: room });
  await expect.poll(held.count).toBe(1);
  ada.ws.terminate();
  await expect.poll(() => one.logs.filter((line) => line.includes('1006')).length).toBe(1);
  held.release();
  ben.send({ type: 'open', roomId: '019b0000-0000-7000-8000-000000000000' });
  await ben.until('refused');
  const count = held.count();
  await send();
  await ben.settle();
  // Nobody has the room open, so nothing is loaded for it.
  expect(held.count()).toBe(count);
});

test('a token ends in time, also when the computer has slept', async () => {
  const { room, as, token } = await chat.space({ ada: 'member' });
  const ada = await connect(chat, await token('ada'));
  await ada.open(room);
  vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 });
  try {
    await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'secret' });
    expect(await ada.closed).toEqual({ code: 4401, reason: 'token_expired' });
    expect(ada.all('change')).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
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
  const held = hold(one);
  for (let i = 0; i < 6; i++) {
    await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  }
  await expect.poll(held.count).toBeGreaterThan(0);
  held.release();
  await ada.until('resync');
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'last' });
  await expect.poll(() => ada.all('change').at(-1)?.number).toBe(7);
});

test('changes that are too large for one turn arrive in the next one', async () => {
  const one = await replica({});
  const { room, as, token } = await chat.space({ ada: 'member' });
  const ada = await connect(one, await token('ada'));
  await ada.open(room);
  // All of them wait together, however slowly they are sent.
  const held = hold(one);
  for (let i = 0; i < 40; i++) {
    const body = { text: LONG, metadata: { a: 'x'.repeat(16_000) } };
    const { status } = await as('ada')('POST', `/v1/rooms/${room}/messages`, body);
    expect(status).toBe(201);
  }
  held.release();
  await ada.until('change', 40);
  expect(ada.all('change').map(({ number }) => number)).toEqual(
    Array.from({ length: 40 }, (_, i) => i + 1),
  );
  expect(ada.all('resync')).toEqual([]);
});

test('someone who loses access while the unread messages are counted gets no count', async () => {
  const one = await replica({ countMs: 0 });
  const { id, room, as, token } = await chat.space({ ada: 'member', ben: 'member' });
  await as('ben')('PUT', `/v1/rooms/${room}/follow`);
  await as('ada')('PUT', `/v1/rooms/${room}/follow`);
  const [ada, ben] = [
    await connect(one, await token('ada')),
    await connect(one, await token('ben')),
  ];
  const held = hold(one);
  await chat.server('POST', `/v1/rooms/${room}/messages`, { text: 'secret' });
  await expect.poll(held.count).toBeGreaterThan(0);
  await chat.server('DELETE', `/v1/rooms/${id}/members/ben`);
  held.release();
  await ada.until('unread');
  await ben.settle();
  expect(ben.all('unread')).toEqual([]);
});

test('notices of a later version are ignored', async () => {
  const { room, as, token } = await chat.space({ ada: 'member' });
  const ada = await connect(chat, await token('ada'));
  await ada.open(room);
  const later = { type: 'typing', roomId: room, userId: 'ada' };
  for (const notice of [later, null, 7, { userId: 'ada' }]) {
    await chat.db.$client.query("select pg_notify('roomtree_chat', $1)", [JSON.stringify(notice)]);
  }
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  await ada.until('change');
  expect(ada.ws.readyState).toBe(1);
});

test('what a blocked person still gets tells nothing', async () => {
  const { room, token } = await chat.space({ bad: 'member' });
  const [quiet, open] = [
    await connect(chat, await token('bad')),
    await connect(chat, await token('bad')),
  ];
  await open.open(room);
  await chat.server('PUT', '/v1/users/bad', { name: 'bad', disabled: true });
  const before = [quiet.got.length, open.got.length] as const;
  await chat.db.$client.query(
    `select pg_terminate_backend(pid) from pg_stat_activity
     where datname = current_database() and query ilike 'listen%'`,
  );
  await quiet.until('resync');
  await quiet.settle();
  const resync = { type: 'resync', roomId: null };
  expect(quiet.got.slice(before[0])).toEqual([resync, { type: 'pong' }]);
  await chat.server('POST', `/v1/rooms/${room}/messages`, { text: 'secret' });
  expect((await open.closed).code).toBe(4403);
  expect((await quiet.closed).code).toBe(4403);
  expect(open.got.slice(before[1])).toEqual([resync, { type: 'closed', roomId: room }]);
  expect(quiet.got).toHaveLength(before[0] + 2);
});
