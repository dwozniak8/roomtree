import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import {
  connectChat,
  type LiveChat,
  type LiveOptions,
  type LiveRoom,
  type Message,
  type UnreadRoom,
} from '@roomtree/sdk/chat';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ServerMessage } from '../src/live/protocol.js';
import { type TestChat, testChat } from './helpers.js';

/** Tests find the connections for notices by their last query, which a probe would replace. */
const NEVER = 600_000;

let chat: TestChat;
const clients: LiveChat[] = [];
beforeEach(async () => {
  chat = await testChat({ countMs: 50, retryMs: [50, 200], probeMs: NEVER });
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const client of clients.splice(0)) client.close();
  await chat.close();
});

function open(baseUrl: string, token: () => Promise<string>, options: Partial<LiveOptions> = {}) {
  const client = connectChat({ baseUrl, token, retryDelayMs: 100, ...options });
  clients.push(client);
  return client;
}

const SLOW = { timeout: 25_000 };
const VERY_SLOW = { timeout: 50_000 };

/** What the database has, in the form of the SDK. */
async function stored(room: string): Promise<Message[]> {
  const items: Message[] = [];
  let after: string | null = '0';
  while (after !== null) {
    const url = `/v1/rooms/${room}/messages?limit=200&changedAfter=${after}`;
    const { body } = await chat.server('GET', url);
    items.push(...body.items);
    after = body.nextCursor;
  }
  return items.sort((a, b) => a.number - b.number);
}

/** Sends, edits and deletes messages until it is stopped. Failures are fine here. */
function write(as: ReturnType<Awaited<ReturnType<TestChat['space']>>['as']>, room: string) {
  let isStopped = false;
  const ids: string[] = [];
  const pick = () => ids[Math.floor(Math.random() * ids.length)];
  const run = async () => {
    while (!isStopped) {
      const kind = Math.random();
      if (kind < 0.5 || !ids.length) {
        const { status, body } = await as('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
        if (status === 201) ids.push(body.id);
      } else if (kind < 0.9) {
        await as('PATCH', `/v1/messages/${pick()}`, { text: `${Math.random()}` });
      } else await as('DELETE', `/v1/messages/${pick()}`);
    }
  };
  const done = Promise.all(Array.from({ length: 4 }, run));
  return {
    count: () => ids.length,
    stop: () => {
      isStopped = true;
      return done;
    },
  };
}

/** Every client has all messages, in their latest state. */
async function expectSame(rooms: LiveRoom[], room: string): Promise<void> {
  const messages = await stored(room);
  for (const one of rooms) {
    while (one.hasOlder) await one.loadOlder();
    await expect.poll(() => one.messages, SLOW).toEqual(messages);
  }
}

test('two people see the messages and unread counts of each other', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'member' });
  await as('ben')('PUT', `/v1/rooms/${room}/follow`);
  let unread: UnreadRoom[] | undefined;
  const states: string[] = [];
  const ben = open(chat.baseUrl, () => token('ben'), {
    onUnread: (rooms) => {
      unread = rooms;
    },
    onState: (state) => states.push(state),
  });
  let shown: string[] | undefined;
  ben.openRoom(room, {
    onMessages: (messages) => {
      shown = messages.map(({ text }) => text);
    },
  });
  await expect.poll(() => [shown, unread, ben.state]).toEqual([[], [], 'connected']);
  const { body } = await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'one' });
  await expect.poll(() => shown).toEqual(['one']);
  await expect.poll(() => unread?.[0]?.unreadCount).toBe(1);
  await as('ada')('PATCH', `/v1/messages/${body.id}`, { text: 'two' });
  await expect.poll(() => shown).toEqual(['two']);
  await as('ben')('PUT', `/v1/rooms/${room}/read`, { number: 2 });
  await expect.poll(() => unread).toEqual([]);
  expect(states).toEqual(['connected']);
});

test('nothing is lost with many writers, two replicas and every kind of failure', async () => {
  const people = { ada: 'member', ben: 'viewer' };
  const { room, as, token } = await chat.space(people);
  const other = await chat.replica({
    live: { retryMs: [50, 200], changesPerTurn: 5, probeMs: NEVER },
  });
  // Connections through this can be cut.
  const links = new Set<Socket>();
  const proxy = createServer((client) => {
    const server = connect(other.port, '127.0.0.1');
    for (const socket of [client, server]) {
      links.add(socket);
      socket.on('error', () => {}).on('close', () => links.delete(socket));
    }
    client.pipe(server).pipe(client);
    client.on('close', () => server.destroy());
    server.on('close', () => client.destroy());
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const unstable = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const writer = write(as('ada'), room);
  const rooms: LiveRoom[] = [];
  const closed: string[] = [];
  const join = (baseUrl: string) => {
    const client = open(baseUrl, () => token('ben'));
    const onClosed = (code: string) => closed.push(code);
    rooms.push(client.openRoom(room, { onMessages() {}, onClosed }));
  };
  try {
    for (let round = 0; round < 6; round++) {
      for (const url of [chat.baseUrl, other.baseUrl, unstable]) join(url);
      const enough = writer.count() + 10;
      await expect.poll(writer.count, SLOW).toBeGreaterThan(enough);
      if (round % 3 === 0) for (const link of links) link.destroy();
      if (round % 3 === 1) {
        // The connections for notices only.
        await chat.db.$client.query(
          `select pg_terminate_backend(pid) from pg_stat_activity
           where datname = current_database() and query ilike 'listen%'`,
        );
      }
      if (round % 3 === 2) {
        // All connections, as when PostgreSQL restarts.
        await chat.db.$client
          .query(
            `select pg_terminate_backend(pid) from pg_stat_activity
             where datname = current_database()`,
          )
          .catch(() => {});
      }
    }
    await expect.poll(writer.count, SLOW).toBeGreaterThan(writer.count() + 10);
  } finally {
    await writer.stop();
  }
  await expect.poll(() => clients.every(({ state }) => state === 'connected'), SLOW).toBe(true);
  await expectSame(rooms, room);
  expect(closed).toEqual([]);
  for (const link of links) link.destroy();
  proxy.close();
});

test('a client whose connection loses messages ends with the state of the database', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'viewer' });
  // Loses and repeats messages, which the real one never does.
  class Unreliable extends WebSocket {
    override set onmessage(handler: ((event: MessageEvent) => void) | null) {
      super.onmessage =
        handler &&
        ((event) => {
          const { type } = JSON.parse(event.data) as ServerMessage;
          const count = type === 'change' ? Math.floor(Math.random() * 3) : 1;
          for (let i = 0; i < count; i++) handler(event);
        });
    }
  }
  const client = open(chat.baseUrl, () => token('ben'), { WebSocket: Unreliable as never });
  const feed = client.openRoom(room, { onMessages() {} });
  const writer = write(as('ada'), room);
  await expect.poll(writer.count, SLOW).toBeGreaterThan(60);
  await writer.stop();
  // Only a later message can show that the last one is missing.
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'last' });
  await expectSame([feed], room);
});

test('clients have the state of the database after a backup was restored', async () => {
  const { room, as, token } = await chat.space({ ada: 'member', ben: 'viewer' });
  const send = async (text: string) => {
    const { status } = await as('ada')('POST', `/v1/rooms/${room}/messages`, { text });
    expect(status).toBe(201);
  };
  for (let i = 0; i < 60; i++) await send(`kept ${i}`);
  const { $client } = chat.db;
  for (let i = 0; i < 20; i++) await send(`lost ${i}`);
  const client = open(chat.baseUrl, () => token('ben'));
  const feed = client.openRoom(room, { onMessages() {} });
  await expect.poll(() => feed.messages.at(-1)?.text).toBe('lost 19');
  await feed.loadOlder();

  // The backup is from before the last 20.
  await $client.query('delete from messages where number > 60');
  await $client.query('update room_state set last_number = 60');
  await $client.query(
    `select pg_terminate_backend(pid) from pg_stat_activity
     where datname = current_database() and query ilike 'listen%'`,
  );
  await expect.poll(() => feed.messages.at(-1)?.text, SLOW).toBe('kept 59');
  // These get the numbers of the lost ones.
  for (let i = 0; i < 25; i++) await send(`new ${i}`);
  await expectSame([feed], room);
  expect(feed.messages).toHaveLength(85);
});

test('the connection goes on after its token has expired, with newer ones', async () => {
  const { room, id, as } = await chat.space({ ada: 'member' });
  const { externalId } = (await chat.server('GET', `/v1/rooms/${id}`)).body;
  let tokens = 0;
  let firstEnd = 0;
  const token = () => {
    tokens += 1;
    // Five to six seconds, with the 30 that services add. The client renews after half of them.
    const exp = Math.floor(Date.now() / 1000) - 24;
    firstEnd ||= (exp + 30) * 1000;
    return chat.issuer.sign({ sub: 'ada', name: 'ada', roomId: externalId, exp });
  };
  const states: string[] = [];
  const client = open(chat.baseUrl, token, { onState: (state) => states.push(state) });
  const feed = client.openRoom(room, { onMessages() {} });
  await expect.poll(() => Date.now(), SLOW).toBeGreaterThan(firstEnd + 1_000);
  expect(tokens).toBeGreaterThan(2);
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  await expect.poll(() => feed.messages.length).toBe(1);
  expect(states).toEqual(['connected']);
});

test('many clients that come back at once all get what they missed', async () => {
  const count = 400;
  const people = Object.fromEntries(
    Array.from({ length: count / 4 }, (_, i) => [`p${i}`, 'viewer']),
  );
  const { room, as, token } = await chat.space({ ada: 'member', ...people });
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'first' });
  const query = chat.db.$client.query.bind(chat.db.$client) as (
    ...parameters: unknown[]
  ) => Promise<unknown>;
  const feeds: LiveRoom[] = [];
  for (let i = 0; i < count; i++) {
    const client = open(chat.baseUrl, () => token(`p${i % (count / 4)}`));
    feeds.push(client.openRoom(room, { onMessages() {} }));
  }
  const have = (length: number) => () =>
    feeds.filter(({ messages }) => messages.length === length).length;
  await expect.poll(have(1), VERY_SLOW).toBe(count);
  let refused = 0;
  // No list is answered before one was refused, so the places for lists are full for certain.
  const { promise: isFull, resolve: full } = Promise.withResolvers<void>();
  chat.http.on('request', (_request, response) => {
    response.on('finish', () => {
      if (response.statusCode !== 503) return;
      refused += 1;
      full();
    });
  });
  vi.spyOn(chat.db.$client, 'query').mockImplementation((async (...parameters: unknown[]) => {
    const [{ text }] = parameters as [{ text?: string }];
    if (text?.includes('recursive')) await isFull;
    return query(...parameters);
  }) as never);
  // Written while nobody listens: every client has to ask.
  await chat.db.$client.query(
    `select pg_terminate_backend(pid) from pg_stat_activity
     where datname = current_database() and query ilike 'listen%'`,
  );
  await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'missed' });
  await expect.poll(have(2), VERY_SLOW).toBe(count);
  expect(refused).toBeGreaterThan(0);
}, 120_000);
