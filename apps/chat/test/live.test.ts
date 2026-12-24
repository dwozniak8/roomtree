import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';
import { ORIGIN, type TestChat, testChat } from './helpers.js';
import { connectLive, type LiveClient } from './live-client.js';

let chat: TestChat;
let other: { baseUrl: string };
beforeAll(async () => {
  chat = await testChat({ countMs: 20 });
  other = await chat.replica({ live: { countMs: 20 } });
});
afterAll(() => chat.close());

const clients: LiveClient[] = [];
afterEach(() => {
  for (const { ws } of clients.splice(0)) ws.terminate();
});

async function connect(baseUrl = chat.baseUrl, headers = {}) {
  const client = await connectLive(baseUrl, headers);
  clients.push(client);
  return client;
}

/** Someone who has the room open. */
async function inRoom(token: string, room: string, baseUrl?: string) {
  const client = await connect(baseUrl);
  await client.authenticate(token);
  await client.open(room);
  return client;
}

test('every change of an open room arrives in all replicas, with its number and the message', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'viewer', eve: 'viewer' });
  const ada = as('ada');
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'before' });
  const [ben, eve] = [
    await inRoom(await token('ben'), room),
    await inRoom(await token('eve'), room.toUpperCase(), other.baseUrl),
  ];
  expect(ben.all('opened')).toEqual([{ type: 'opened', roomId: room, lastNumber: 1 }]);

  const sent = (await ada('POST', `/v1/rooms/${room}/messages`, { text: 'one' })).body;
  await ben.until('change', 1);
  const url = `/v1/messages/${sent.id}`;
  const edited = (await ada('PATCH', url, { text: 'two' })).body;
  await ben.until('change', 2);
  await ada('POST', `${url}/thread`, { name: 'Thread' });
  await ben.until('change', 3);
  await ada('DELETE', url);
  for (const client of [ben, eve]) {
    await client.until('change', 4);
    const changes = client.all('change');
    expect(changes.map(({ number }) => number)).toEqual([2, 3, 4, 5]);
    expect(changes.every(({ roomId }) => roomId === room)).toBe(true);
    expect(changes.at(-1)?.message).toMatchObject({ id: sent.id, changeNumber: 5, text: '' });
    expect(changes.at(-1)?.message.deletedAt).toBeTruthy();
  }
  expect(ben.all('change')[0]?.message).toEqual(sent);
  expect(ben.all('change')[1]?.message).toEqual(edited);

  ben.send({ type: 'close', roomId: room });
  await ben.settle();
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'after' });
  await eve.until('change', 5);
  await ben.settle();
  expect(ben.all('change')).toHaveLength(4);
});

test('the numbers follow each other for a client that opens the room while others write', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'viewer' });
  const [ada, ben] = [as('ada'), await token('ben')];
  let isDone = false;
  const writers = Array.from({ length: 5 }, async () => {
    while (!isDone) await ada('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  });
  const readers = await Promise.all(
    Array.from({ length: 10 }, (_, i) => inRoom(ben, room, i % 2 ? other.baseUrl : undefined)),
  );
  await Promise.all(readers.map((reader) => reader.until('change', 30)));
  isDone = true;
  await Promise.all(writers);
  const { lastNumber } = (await ada('GET', `/v1/rooms/${room}/messages`)).body;
  for (const reader of readers) {
    const from = reader.all('opened')[0]?.lastNumber as number;
    await reader.until('change', lastNumber - from);
    const numbers = reader.all('change').map(({ number }) => number);
    expect(numbers).toEqual(Array.from({ length: lastNumber - from }, (_, i) => from + i + 1));
  }
});

test('the first message has to be a valid token', async () => {
  const { room, token } = await chat.space({ ada: 'member' });
  const { sub, exp } = { sub: 'ada', exp: Math.floor(Date.now() / 1000) - 100 };
  const cases: [unknown, number, string][] = [
    [{ type: 'open', roomId: room }, 4401, 'credentials_required'],
    [{ type: 'ping' }, 4401, 'credentials_required'],
    [{ type: 'authenticate', token: 'x' }, 4401, 'invalid_token'],
    [{ type: 'authenticate', token: 'test-server-key' }, 4401, 'invalid_token'],
    [{ type: 'authenticate', token: await chat.issuer.sign({ sub, exp }) }, 4401, 'token_expired'],
    [
      { type: 'authenticate', token: await chat.issuer.sign({ sub, roomId: 'nowhere' }) },
      4403,
      'token_room_not_found',
    ],
    [{ type: 'authenticate' }, 4400, 'validation_failed'],
    [{ type: 'authenticate', token: await token('ada'), more: 1 }, 4400, 'validation_failed'],
    [{ type: 'unknown' }, 4400, 'validation_failed'],
    [[], 4400, 'validation_failed'],
  ];
  for (const [message, code, reason] of cases) {
    const client = await connect();
    client.send(message);
    expect(await client.closed, JSON.stringify(message)).toEqual({ code, reason });
    expect(client.got).toEqual([]);
  }
  for (const data of ['no JSON', Buffer.from('{"type":"ping"}')]) {
    const client = await connect();
    await client.authenticate(await token('ada'));
    client.ws.send(data);
    expect((await client.closed).code).toBe(4400);
  }
  const client = await connect();
  await client.authenticate(await token('ada'));
  client.send({ type: 'open', roomId: 'x'.repeat(17_000) });
  expect((await client.closed).code).toBe(1009);
});

test('only pages of the adopter can connect, and other clients', async () => {
  await connect(chat.baseUrl, { origin: ORIGIN });
  await expect(connect(chat.baseUrl, { origin: 'https://evil.example.com' })).rejects.toThrow(
    '403',
  );
});

test('the token is never in a log, whether it is right or wrong', async () => {
  const { token } = await chat.space({ ada: 'member' });
  const valid = await token('ada');
  const broken = `${valid.slice(0, -5)}XXXXX`;
  await (await connect()).authenticate(valid);
  const client = await connect();
  client.send({ type: 'authenticate', token: broken });
  await client.closed;
  const text = chat.logs.join('');
  expect(text).not.toContain(valid.split('.')[1]);
  expect(text).not.toContain(broken);
});

test('a newer token extends the connection, but not for somebody else or another space', async () => {
  const [one, two] = [
    await chat.space({ ada: 'member', ben: 'member' }),
    await chat.space({ ada: 'member' }),
  ];
  const cases = [
    [await one.token('ben'), 4403],
    [await two.token('ada'), 4403],
    ['x', 4401],
  ] as const;
  for (const [token, code] of cases) {
    const client = await connect();
    await client.authenticate(await one.token('ada'));
    client.send({ type: 'authenticate', token });
    expect((await client.closed).code).toBe(code);
  }
  const { externalId } = (await chat.server('GET', `/v1/rooms/${one.id}`)).body;
  // The service accepts a token for 30 seconds longer.
  const soon = () => {
    const exp = Math.floor(Date.now() / 1000) - 22;
    return chat.issuer.sign({ sub: 'ada', name: 'ada', roomId: externalId, exp });
  };
  const [expiring, extended] = [await connect(), await connect()];
  await Promise.all([expiring.authenticate(await soon()), extended.authenticate(await soon())]);
  const { expiresIn } = await extended.authenticate(await one.token('ada'));
  expect(expiresIn).toBeGreaterThan(890);
  expect(await expiring.closed).toEqual({ code: 4401, reason: 'token_expired' });
  await extended.settle();
});

test('a room without access cannot be opened, and looks like none', async () => {
  const [one, two] = [
    await chat.space({ ada: 'admin', ben: 'member' }),
    await chat.space({ ben: 'admin' }),
  ];
  const hidden = await one.as('ada')('POST', `/v1/rooms/${one.id}/children`, {
    name: 'Hidden',
    isPrivate: true,
  });
  const ben = await connect();
  await ben.authenticate(await one.token('ben'));
  const ids = [hidden.body.id, two.room, '019b0000-0000-7000-8000-000000000000'];
  for (const roomId of ids) ben.send({ type: 'open', roomId });
  await ben.until('refused', 3);
  expect(ben.all('refused')).toEqual(
    ids.map((roomId) => ({ type: 'refused', roomId, code: 'room_not_found' })),
  );
  // The connection goes on.
  await ben.open(one.room);
});

test('one connection can have 50 rooms open', async () => {
  const { id, as, token } = await chat.space({ ada: 'admin' });
  const rooms: string[] = [];
  for (let i = 0; i < 51; i++) {
    rooms.push((await as('ada')('POST', `/v1/rooms/${id}/children`, { name: `${i}` })).body.id);
  }
  const ada = await connect();
  await ada.authenticate(await token('ada'));
  for (const roomId of rooms) ada.send({ type: 'open', roomId });
  const refused = { type: 'refused', roomId: rooms[50], code: 'too_many_open_rooms' };
  expect(await ada.until('refused')).toEqual(refused);
  expect(ada.all('opened')).toHaveLength(50);
  // One that is open can be opened again, and closing one makes room.
  await ada.open(rooms[0] as string);
  ada.send({ type: 'close', roomId: rooms[1] });
  await ada.open(rooms[50] as string);
});

const takeAway: [string, (space: Awaited<ReturnType<TestChat['space']>>) => Promise<unknown>][] = [
  ['a role is removed', ({ id }) => chat.server('DELETE', `/v1/rooms/${id}/members/ben`)],
  [
    'the room becomes private',
    ({ room }) => chat.server('PATCH', `/v1/rooms/${room}`, { isPrivate: true }),
  ],
  [
    'a room above becomes private',
    async ({ room }) => {
      const { parentId } = (await chat.server('GET', `/v1/rooms/${room}`)).body;
      await chat.server('PATCH', `/v1/rooms/${parentId}`, { isPrivate: true });
    },
  ],
];
test.each(takeAway)('nothing arrives any more after %s', async (_, remove) => {
  const space = await chat.space({ ada: 'admin', ben: 'member' });
  const parent = await chat.server('POST', `/v1/rooms/${space.id}/children`, { name: 'Parent' });
  const { body } = await chat.server('POST', `/v1/rooms/${parent.body.id}/children`, { name: 'x' });
  const room = body.id;
  // Ada keeps access in every case.
  await chat.server('PUT', `/v1/rooms/${room}/members/ada`, { role: 'admin' });
  const [ada, ben] = [
    await inRoom(await space.token('ada'), room),
    await inRoom(await space.token('ben'), room),
  ];
  await space.as('ben')('PUT', `/v1/rooms/${room}/follow`);
  await ben.until('unread');
  const before = ben.got.length;
  await remove({ ...space, room });
  for (const count of [1, 2, 3]) {
    await chat.server('POST', `/v1/rooms/${room}/messages`, { text: 'secret' });
    await ada.until('change', count);
    await ada.until('unread', count);
  }
  await ben.settle();
  expect(ben.got.slice(before, -1)).toEqual([{ type: 'closed', roomId: room }]);
});

test('a deleted room is closed', async () => {
  const { room, token } = await chat.space({ ben: 'member' });
  const ben = await inRoom(await token('ben'), room, other.baseUrl);
  expect((await chat.server('DELETE', `/v1/rooms/${room}`)).status).toBe(204);
  await chat.handleEvents();
  expect(await ben.until('closed')).toEqual({ type: 'closed', roomId: room });
});

test('blocked and deleted people are disconnected', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', bad: 'member', gone: 'member' });
  const bad = await inRoom(await token('bad'), room);
  const second = await connect(chat.baseUrl);
  await second.authenticate(await token('bad'));
  const gone = await connect(other.baseUrl);
  await gone.authenticate(await token('gone'));
  await chat.server('PUT', '/v1/users/bad', { name: 'bad', disabled: true });
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'secret' });
  expect(await bad.closed).toEqual({ code: 4403, reason: 'user_disabled' });
  expect(await second.closed).toEqual({ code: 4403, reason: 'user_disabled' });
  expect(bad.all('change')).toEqual([]);
  expect((await chat.server('DELETE', '/v1/users/gone')).status).toBe(204);
  await chat.handleEvents();
  expect(await gone.closed).toEqual({ code: 4403, reason: 'user_deleted' });
});

test('unread counts arrive for followed rooms, open or not', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'member', eve: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  await ben('PUT', `/v1/rooms/${room}/follow`);
  const [one, two, eve] = [await connect(), await connect(other.baseUrl), await connect()];
  await Promise.all([one, two].map(async (client) => client.authenticate(await token('ben'))));
  await eve.authenticate(await token('eve'));
  const last = () => [one, two].map((client) => client.all('unread').at(-1));
  const both = (unreadCount: number, mentionCount: number, lastNumber: number) => {
    const message = { type: 'unread', roomId: room, unreadCount, mentionCount, lastNumber };
    return expect.poll(last).toEqual([message, message]);
  };
  const mentions = ['ben'];
  const sent = await ada('POST', `/v1/rooms/${room}/messages`, { text: 'x', mentions });
  await both(1, 1, 1);
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'y' });
  await both(2, 1, 2);
  await ada('DELETE', `/v1/messages/${sent.body.id}`);
  await both(1, 0, 3);
  await ben('PUT', `/v1/rooms/${room}/read`, { number: 2 });
  await both(0, 0, 3);
  // Reading the same again tells nobody anything.
  const count = one.all('unread').length;
  await ben('PUT', `/v1/rooms/${room}/read`, { number: 1 });
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'z' });
  await both(1, 0, 4);
  expect(one.all('unread')).toHaveLength(count + 1);
  await ben('DELETE', `/v1/rooms/${room}/follow`);
  await both(0, 0, 4);
  await eve.settle();
  expect(eve.all('unread')).toEqual([]);
});

test('unread counts of one space do not reach a connection to another', async () => {
  const [one, two] = [await chat.space({ ada: 'member' }), await chat.space({ ada: 'member' })];
  await one.as('ada')('PUT', `/v1/rooms/${one.room}/follow`);
  const [here, there] = [await connect(), await connect()];
  await here.authenticate(await one.token('ada'));
  await there.authenticate(await two.token('ada'));
  await chat.server('POST', `/v1/rooms/${one.room}/messages`, { text: 'x' });
  await here.until('unread');
  await one.as('ada')('PUT', `/v1/rooms/${one.room}/read`, { number: 1 });
  await here.until('unread', 2);
  await there.settle();
  expect(there.all('unread')).toEqual([]);
});
