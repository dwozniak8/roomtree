import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Message, UnreadRoom } from '../src/chat.js';
import { connectChat, type LiveOptions, type LiveSocket } from '../src/live.js';
import type { ServerMessage } from '../src/live-protocol.js';

const ROOM = 'r1';

class FakeSocket implements LiveSocket {
  onopen: LiveSocket['onopen'] = null;
  onmessage: LiveSocket['onmessage'] = null;
  onclose: LiveSocket['onclose'] = null;
  onerror: LiveSocket['onerror'] = null;
  sent: Record<string, unknown>[] = [];
  isClosed = false;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  close(): void {
    this.isClosed = true;
  }
  get(message: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
  accept(expiresIn = 900): void {
    this.onopen?.();
    this.get({ type: 'authenticated', expiresAt: new Date().toISOString(), expiresIn });
  }
  types = () => this.sent.map(({ type }) => type);
}

let sockets: FakeSocket[] = [];
const socket = () => sockets.at(-1) as FakeSocket;
beforeEach(() => {
  sockets = [];
  vi.useFakeTimers();
  // The longest delay, so that nothing happens before it.
  vi.spyOn(Math, 'random').mockReturnValue(1);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
/** Lets everything happen that needs no time. */
const settle = () => vi.advanceTimersByTimeAsync(0);

/** The messages of one room in the service. */
function service() {
  let messages: Message[] = [];
  let lastNumber = 0;
  const requests: string[] = [];
  const state = {
    status: 200,
    code: 'service_unavailable',
    unread: [] as UnreadRoom[],
    /** An answer that is not from the service. */
    foreign: undefined as (() => Response) | undefined,
  };
  let gate: Promise<void> = Promise.resolve();
  const change = (id: string, values: Partial<Message> = {}) => {
    lastNumber += 1;
    const old = messages.find((message) => message.id === id);
    const message = {
      ...{ id, roomId: ROOM, number: lastNumber, text: id },
      ...old,
      ...values,
      changeNumber: lastNumber,
    } as Message;
    if (old) messages.splice(messages.indexOf(old), 1, message);
    else messages.push(message);
    return { type: 'change' as const, roomId: ROOM, number: lastNumber, message };
  };
  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    requests.push(url.pathname + url.search);
    const answer = () => {
      if (state.foreign) return state.foreign();
      if (state.status !== 200) {
        return Response.json(
          { code: state.code },
          { status: state.status, headers: { 'content-type': 'application/problem+json' } },
        );
      }
      if (url.pathname === '/v1/unread') {
        return Response.json({ items: state.unread, nextCursor: null });
      }
      const query = Object.fromEntries(url.searchParams);
      const limit = Math.min(Number(query.limit), 3);
      const after = query.changedAfter;
      const before = Number(query.cursor ?? Number.POSITIVE_INFINITY);
      const found =
        after === undefined
          ? messages.filter(({ number }) => number < before).sort((a, b) => b.number - a.number)
          : messages
              .filter(({ changeNumber }) => changeNumber > Number(after))
              .sort((a, b) => a.changeNumber - b.changeNumber);
      const items = found.slice(0, limit);
      const last = items.at(-1);
      const key = after === undefined ? last?.number : last?.changeNumber;
      return Response.json({
        items,
        nextCursor: found.length > limit ? String(key) : null,
        lastNumber,
      });
    };
    const response = answer();
    await gate;
    return response;
  };
  return {
    /** A backup from the moment of this number replaces everything. */
    restore(number: number, history: Message[]) {
      messages = history;
      lastNumber = number;
    },
    all: () => [...messages],
    requests,
    state,
    change,
    fetch,
    last: () => lastNumber,
    /** Answers are made at once, but arrive only after the returned function is called. */
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>();
      gate = promise;
      return () => {
        gate = Promise.resolve();
        resolve();
      };
    },
  };
}

function connect(chat: ReturnType<typeof service>, options: Partial<LiveOptions> = {}) {
  const states: string[] = [];
  const live = connectChat({
    baseUrl: 'https://chat.example.com/',
    token: () => 'token',
    fetch: chat.fetch,
    WebSocket: FakeSocket,
    onState: (state, reason) => states.push(reason ? `${state} ${reason}` : state),
    ...options,
  });
  return { live, states };
}

/** A connected client with the room open. */
async function inRoom(chat: ReturnType<typeof service>, options: Partial<LiveOptions> = {}) {
  const { live, states } = connect(chat, options);
  await settle();
  socket().accept();
  const shown: string[] = [];
  const closed: string[] = [];
  const room = live.openRoom(ROOM, {
    onMessages: (messages) => shown.push(messages.map(({ text }) => text).join(' ')),
    onClosed: (code) => closed.push(code),
  });
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: chat.last() });
  await settle();
  return { live, states, room, shown, closed };
}

test('it authenticates in the first message, and the token is not in the address', async () => {
  const chat = service();
  const { live, states } = connect(chat);
  await settle();
  expect(socket().url).toBe('wss://chat.example.com/v1/live');
  expect(live.state).toBe('connecting');
  socket().onopen?.();
  expect(socket().sent).toEqual([{ type: 'authenticate', token: 'token' }]);
  socket().accept();
  expect(states).toEqual(['connected']);
  live.close();
  expect(socket().isClosed).toBe(true);
  expect(live.state).toBe('stopped');
  await vi.advanceTimersByTimeAsync(600_000);
  expect(sockets).toHaveLength(1);
  expect(states).toEqual(['connected']);
  expect(() => live.openRoom(ROOM, { onMessages() {} })).toThrow();
});

test('the token is renewed 45 seconds before it expires, also with a wrong clock', async () => {
  const chat = service();
  const tokens = ['one', 'two', new Error('no network'), 'three'];
  const token = () => {
    const next = tokens.shift();
    if (typeof next === 'string') return next;
    throw next;
  };
  const { states } = connect(chat, { token });
  await settle();
  socket().accept(900);
  const sent = () => socket().sent.filter(({ type }) => type === 'authenticate');
  // Something arrives now and then, so the client never has to ask.
  const pass = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      await vi.advanceTimersByTimeAsync(1_000);
      if (i % 5 === 0) socket().get({ type: 'pong' });
    }
  };
  await pass(854);
  expect(sent()).toHaveLength(1);
  await pass(2);
  expect(sent().at(-1)).toEqual({ type: 'authenticate', token: 'two' });
  socket().get({ type: 'authenticated', expiresAt: '', expiresIn: 60 });
  await pass(31);
  expect(sent()).toHaveLength(2);
  await pass(5);
  expect(sent().at(-1)).toEqual({ type: 'authenticate', token: 'three' });
  expect(states).toEqual(['connected']);
  expect(sockets).toHaveLength(1);
});

test('it connects again after growing delays, which are short again later', async () => {
  const chat = service();
  const { states } = connect(chat);
  await settle();
  for (const delay of [4_000, 8_000, 16_000, 30_000, 30_000]) {
    const count = sockets.length;
    socket().onclose?.({ code: 1006, reason: '' });
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(sockets).toHaveLength(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(count + 1);
  }
  socket().accept();
  await vi.advanceTimersByTimeAsync(11_000);
  socket().onclose?.({ code: 1012, reason: 'restarting' });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(sockets).toHaveLength(7);
  expect(states).toEqual(['disconnected', 'connected', 'disconnected restarting']);
});

test('it stops when the service refuses the user', async () => {
  const chat = service();
  const { live, states, closed } = await inRoom(chat);
  const old = socket();
  old.onclose?.({ code: 4403, reason: 'user_disabled' });
  await vi.advanceTimersByTimeAsync(600_000);
  expect(sockets).toHaveLength(1);
  expect(states).toEqual(['connected', 'stopped user_disabled']);
  expect(live.state).toBe('stopped');
  expect(closed).toEqual([]);
});

test('it says each time that the token was refused, so that the next one can be new', async () => {
  const chat = service();
  let current = 'old';
  let refusals = 0;
  const token = () => current;
  const { live } = connect(chat, {
    token,
    onState: (_state, reason) => {
      if (reason === 'invalid_token') refusals += 1;
      // Your server needs a moment before it has a new key.
      if (refusals === 2) current = 'new';
    },
  });
  await settle();
  socket().accept();
  await vi.advanceTimersByTimeAsync(11_000);
  socket().onclose?.({ code: 1012, reason: 'restarting' });
  await vi.advanceTimersByTimeAsync(2_000);
  for (const delay of [4_000, 8_000, 16_000]) {
    socket().onclose?.({ code: 1006, reason: '' });
    await vi.advanceTimersByTimeAsync(delay);
  }
  // The service works again, so a new token is tried soon.
  socket().onclose?.({ code: 4401, reason: 'invalid_token' });
  expect(refusals).toBe(1);
  const count = sockets.length;
  await vi.advanceTimersByTimeAsync(2_000);
  expect(sockets).toHaveLength(count + 1);
  socket().onclose?.({ code: 4401, reason: 'invalid_token' });
  expect(refusals).toBe(2);
  await vi.advanceTimersByTimeAsync(4_000);
  socket().onopen?.();
  expect(socket().sent).toEqual([{ type: 'authenticate', token: 'new' }]);
  socket().accept();
  expect(live.state).toBe('connected');
});

test('a token that cannot be had and a socket that never answers count as failures', async () => {
  const chat = service();
  let isBroken = true;
  const token = () => {
    if (isBroken) throw new Error('no network');
    return 'token';
  };
  const { states } = connect(chat, { token });
  await settle();
  expect(states).toEqual(['disconnected']);
  expect(sockets).toHaveLength(0);
  isBroken = false;
  await vi.advanceTimersByTimeAsync(4_000);
  expect(sockets).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(30_000 + 8_000);
  expect(sockets).toHaveLength(2);
  expect(sockets[0]?.isClosed).toBe(true);
});

test('it notices a connection that does not work any more', async () => {
  const chat = service();
  const { states } = connect(chat);
  await settle();
  socket().accept();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(socket().types()).toEqual(['authenticate', 'ping']);
  socket().get({ type: 'pong' });
  await vi.advanceTimersByTimeAsync(39_999);
  expect(states).toEqual(['connected']);
  await vi.advanceTimersByTimeAsync(1);
  expect(states).toEqual(['connected', 'disconnected']);
  expect(socket().isClosed).toBe(true);
});

test('messages are shown in order, and changes are applied once and never backwards', async () => {
  const chat = service();
  chat.change('a');
  chat.change('b');
  const { shown, room } = await inRoom(chat);
  expect(shown).toEqual(['a b']);
  const requests = chat.requests.length;
  const [c, edited, again] = [
    chat.change('c'),
    chat.change('a', { text: 'A' }),
    chat.change('a', { text: 'AA' }),
  ];
  socket().get(c);
  socket().get({ ...edited, message: again.message });
  socket().get({ ...again, message: again.message });
  expect(shown.slice(1)).toEqual(['a b c', 'AA b c']);
  // An older state of a message changes nothing.
  socket().get({ ...again, number: chat.last(), message: edited.message });
  expect(room.messages.map(({ text }) => text)).toEqual(['AA', 'b', 'c']);
  await settle();
  expect(chat.requests).toHaveLength(requests);
});

test('what arrives while the history loads is not lost, and does not go backwards', async () => {
  const chat = service();
  chat.change('a');
  const { live } = connect(chat);
  await settle();
  socket().accept();
  const release = chat.hold();
  const shown: string[] = [];
  live.openRoom(ROOM, {
    onMessages: (messages) => shown.push(messages.map(({ text }) => text).join(' ')),
  });
  await settle();
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 1 });
  socket().get(chat.change('a', { text: 'A' }));
  socket().get(chat.change('b'));
  expect(shown).toEqual([]);
  release();
  await settle();
  expect(shown).toEqual(['A b']);
});

test('a missing number makes it load the changes, all pages of them', async () => {
  const chat = service();
  const { shown } = await inRoom(chat);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) chat.change(id);
  socket().get(chat.change('h'));
  await settle();
  expect(shown.at(-1)).toBe('a b c d e f g h');
  expect(chat.requests.filter((url) => url.includes('changedAfter'))).toEqual([
    '/v1/rooms/r1/messages?limit=200&changedAfter=0',
    '/v1/rooms/r1/messages?limit=200&changedAfter=3',
    '/v1/rooms/r1/messages?limit=200&changedAfter=6',
  ]);
});

test('after a lost connection it loads what is missing, and only then', async () => {
  const chat = service();
  chat.change('a');
  const { shown } = await inRoom(chat);
  const reconnect = async () => {
    socket().onclose?.({ code: 1006, reason: '' });
    await vi.advanceTimersByTimeAsync(8_000);
    socket().accept();
    expect(socket().sent.at(-1)).toEqual({ type: 'open', roomId: ROOM });
  };
  await reconnect();
  const requests = chat.requests.length;
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 1 });
  await settle();
  expect(chat.requests).toHaveLength(requests);
  await reconnect();
  chat.change('b');
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 2 });
  await settle();
  expect(shown.at(-1)).toBe('a b');
});

test('it loads the changes when the service says that some may be missing', async () => {
  const chat = service();
  const { shown } = await inRoom(chat);
  chat.change('a');
  socket().get({ type: 'resync', roomId: ROOM });
  await settle();
  expect(shown.at(-1)).toBe('a');
  chat.change('b');
  socket().get({ type: 'resync', roomId: null });
  // Not all clients at once.
  await vi.advanceTimersByTimeAsync(1_999);
  expect(shown.at(-1)).toBe('a');
  await vi.advanceTimersByTimeAsync(1);
  expect(shown.at(-1)).toBe('a b');
});

test('it loads every page also when no number says that something is missing', async () => {
  const chat = service();
  const { shown } = await inRoom(chat);
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) chat.change(id);
  socket().get({ type: 'resync', roomId: ROOM });
  await settle();
  expect(shown.at(-1)).toBe('a b c d e f g');
  const requests = chat.requests.length;
  socket().get(chat.change('h'));
  await settle();
  expect(chat.requests).toHaveLength(requests);
});

test('it does not wait any longer when it is connected again', async () => {
  const chat = service();
  const { shown } = await inRoom(chat);
  chat.state.status = 503;
  chat.change('a');
  socket().get({ type: 'resync', roomId: ROOM });
  // The next attempt is 30 seconds away.
  await vi.advanceTimersByTimeAsync(2_000 + 4_000 + 8_000 + 16_000 + 1);
  chat.state.status = 200;
  socket().onclose?.({ code: 1012, reason: 'restarting' });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(shown.at(-1)).toBe('');
  socket().accept();
  await settle();
  expect(shown.at(-1)).toBe('a');
});

test('a room that opens does not wait for the lists of others', async () => {
  const chat = service();
  const { live } = await inRoom(chat);
  const release = chat.hold();
  socket().get({ type: 'resync', roomId: ROOM });
  await settle();
  const requests = chat.requests.length;
  live.openRoom('r2', { onMessages() {} });
  await settle();
  expect(chat.requests.slice(requests)).toEqual(['/v1/rooms/r2/messages?limit=50']);
  release();
});

test('it asks until it gets the changes, and does not ask for what it has', async () => {
  const chat = service();
  const { shown } = await inRoom(chat);
  chat.state.status = 503;
  chat.change('a');
  socket().get(chat.change('b'));
  await vi.advanceTimersByTimeAsync(120_000);
  const attempts = chat.requests.filter((url) => url.includes('changedAfter=0')).length;
  expect(attempts).toBeGreaterThan(5);
  expect(attempts).toBeLessThan(10);
  expect(shown.at(-1)).toBe('b');
  chat.state.status = 200;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(shown.at(-1)).toBe('a b');
});

test('older messages are loaded on request, with changes that happen meanwhile', async () => {
  const chat = service();
  for (const id of ['a', 'b', 'c', 'd', 'e']) chat.change(id);
  const { room, shown } = await inRoom(chat);
  expect(shown).toEqual(['c d e']);
  expect(room.hasOlder).toBe(true);
  // This one is not loaded, so its change is not shown.
  socket().get(chat.change('b', { text: 'B' }));
  expect(shown).toHaveLength(1);
  const release = chat.hold();
  const loading = room.loadOlder();
  await settle();
  socket().get(chat.change('a', { text: 'A' }));
  release();
  await loading;
  expect(shown.at(-1)).toBe('A B c d e');
  expect(room.hasOlder).toBe(false);
  chat.state.status = 503;
  await expect(room.loadOlder()).resolves.toBeUndefined();
});

test('a room that is not available ends, also in the unread rooms', async () => {
  const chat = service();
  const unread: string[][] = [];
  chat.state.unread = [{ roomId: ROOM, unreadCount: 1, mentionCount: 0, lastNumber: 1 }];
  const { closed, shown } = await inRoom(chat, {
    onUnread: (rooms) => unread.push(rooms.map(({ roomId }) => roomId)),
  });
  expect(unread).toEqual([[ROOM]]);
  const count = shown.length;
  socket().get({ type: 'closed', roomId: ROOM });
  socket().get(chat.change('a'));
  await settle();
  expect(closed).toEqual(['room_not_found']);
  expect(unread.at(-1)).toEqual([]);
  expect(shown).toHaveLength(count);
});

test('refused rooms end with the reason, whoever refuses them', async () => {
  const chat = service();
  const { live } = connect(chat);
  await settle();
  socket().accept();
  const closed: string[] = [];
  const open = () =>
    live.openRoom(ROOM, { onMessages() {}, onClosed: (code) => closed.push(code) });
  open();
  socket().get({ type: 'refused', roomId: ROOM, code: 'too_many_open_rooms' });
  chat.state.status = 404;
  chat.state.code = 'room_not_found';
  open();
  await settle();
  expect(closed).toEqual(['too_many_open_rooms', 'room_not_found']);
});

test('the same room can be open twice, and is closed with the last one', async () => {
  const chat = service();
  const { live, room, shown } = await inRoom(chat);
  const second = live.openRoom(ROOM.toUpperCase(), { onMessages() {} });
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 0 });
  await settle();
  room.close();
  expect(socket().types()).not.toContain('close');
  socket().get(chat.change('a'));
  expect(shown).toEqual(['']);
  expect(second.messages).toHaveLength(1);
  second.close();
  expect(socket().types().at(-1)).toBe('close');
});

test('counts that arrive while the list loads are newer than the list', async () => {
  const chat = service();
  const room = (roomId: string, unreadCount: number) => ({
    ...{ roomId, unreadCount, mentionCount: 0, lastNumber: 9 },
  });
  chat.state.unread = [room('a', 1), room('b', 1)];
  const unread: Record<string, number>[] = [];
  const { live } = connect(chat, {
    onUnread: (rooms) =>
      unread.push(Object.fromEntries(rooms.map((one) => [one.roomId, one.unreadCount]))),
  });
  await settle();
  const release = chat.hold();
  socket().accept();
  await settle();
  socket().get({ type: 'unread', ...room('a', 5) });
  socket().get({ type: 'unread', ...room('b', 0) });
  socket().get({ type: 'unread', ...room('c', 2) });
  expect(unread).toEqual([]);
  release();
  await settle();
  expect(unread).toEqual([{ a: 5, c: 2 }]);
  socket().get({ type: 'unread', ...room('c', 3) });
  expect(unread.at(-1)).toEqual({ a: 5, c: 3 });
  live.close();
  socket().get({ type: 'unread', ...room('c', 4) });
  expect(unread).toHaveLength(2);
});

test('an unknown message is ignored, and an exception in a callback changes nothing', async () => {
  const chat = service();
  const logged = vi.spyOn(console, 'error').mockReturnValue();
  const { live, states } = connect(chat);
  await settle();
  socket().accept();
  const room = live.openRoom(ROOM, {
    onMessages() {
      throw new Error('a bug of the application');
    },
  });
  socket().get({ type: 'typing', roomId: ROOM } as never);
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 0 });
  await settle();
  socket().get(chat.change('a'));
  expect(room.messages).toHaveLength(1);
  expect(logged).toHaveBeenCalled();
  expect(states).toEqual(['connected']);
});

const html = (status: number) => () =>
  new Response('404 page not found', { status, headers: { 'content-type': 'text/plain' } });
const json = (body: unknown) => () => Response.json(body);
const bad: [string, () => Response][] = [
  ['404 of a proxy', html(404)],
  ['403 of a proxy', html(403)],
  ['404 without a code', () => Response.json({}, { status: 404 })],
  ['200 without a list', json({})],
  ['200 with null', json(null)],
  ['200 with a list of nothing', json({ items: [null], nextCursor: null, lastNumber: 1 })],
  ['200 without the latest number', json({ items: [{ id: 'x', number: 1 }], nextCursor: null })],
  ['200 with a cursor that leads nowhere', json({ items: [], nextCursor: '0', lastNumber: 1 })],
  ['200 without content', () => new Response('', { status: 200 })],
];
test.each(bad)('%s closes no room and stops nothing', async (_, foreign) => {
  const chat = service();
  const unread: number[] = [];
  const { shown, closed, room } = await inRoom(chat, {
    onUnread: (rooms) => unread.push(rooms.length),
  });
  chat.change('a');
  chat.state.foreign = foreign;
  chat.state.unread = [{ roomId: ROOM, unreadCount: 1, mentionCount: 0, lastNumber: 1 }];
  const requests = chat.requests.length;
  socket().get({ type: 'resync', roomId: null });
  await vi.advanceTimersByTimeAsync(60_000);
  // With growing pauses, for the room and the counts.
  expect(chat.requests.length - requests).toBeGreaterThan(5);
  expect(chat.requests.length - requests).toBeLessThan(20);
  expect(closed).toEqual([]);
  // The first list has to survive this too.
  const { live, states } = connect(chat);
  const first: string[] = [];
  live.openRoom('r3', { onMessages: (list) => first.push(list.map(({ text }) => text).join()) });
  await settle();
  expect(first).toEqual([]);
  expect(states).toEqual([]);
  chat.state.foreign = undefined;
  await vi.advanceTimersByTimeAsync(31_000);
  expect(shown.at(-1)).toBe('a');
  expect(first.at(-1)).toBe('a');
  expect(unread.at(-1)).toBe(1);
  expect(room.messages).toHaveLength(1);
});

test('older messages are only taken from a valid list', async () => {
  const chat = service();
  for (const id of ['a', 'b', 'c', 'd']) chat.change(id);
  const { room, shown } = await inRoom(chat);
  chat.state.foreign = json({});
  await expect(room.loadOlder()).rejects.toThrow('unexpected_response');
  chat.state.foreign = undefined;
  await room.loadOlder();
  expect(shown.at(-1)).toBe('a b c d');
});

test('a token that never comes delays the lists, but does not stop them', async () => {
  const chat = service();
  for (const id of ['a', 'b', 'c', 'd']) chat.change(id);
  let hangs = false;
  const token = () => (hangs ? new Promise<string>(() => {}) : 'token');
  const { room, shown } = await inRoom(chat, { token });
  hangs = true;
  chat.change('e');
  socket().get({ type: 'resync', roomId: ROOM });
  const older = room.loadOlder().catch((error: Error) => error);
  await vi.advanceTimersByTimeAsync(29_000);
  hangs = false;
  expect(shown.at(-1)).toBe('b c d');
  await vi.advanceTimersByTimeAsync(3_000);
  expect(shown.at(-1)).toBe('b c d e');
  expect(await older).toBeInstanceOf(Error);
  await room.loadOlder();
  expect(shown.at(-1)).toBe('a b c d e');
});

test('a token that never comes does not end the renewal, nor the attempts to connect', async () => {
  const chat = service();
  let hangs = false;
  let calls = 0;
  const token = () => {
    calls += 1;
    return hangs ? new Promise<string>(() => {}) : 'token';
  };
  connect(chat, { token });
  await settle();
  socket().accept(60);
  hangs = true;
  await vi.advanceTimersByTimeAsync(30_500);
  expect(calls).toBe(2);
  hangs = false;
  await vi.advanceTimersByTimeAsync(9_000);
  socket().get({ type: 'pong' });
  await vi.advanceTimersByTimeAsync(7_000);
  expect(socket().types()).toContain('authenticate');
  expect(calls).toBe(3);
  hangs = true;
  socket().onclose?.({ code: 1006, reason: '' });
  await vi.advanceTimersByTimeAsync(4_000);
  hangs = false;
  await vi.advanceTimersByTimeAsync(30_000 + 8_000);
  expect(sockets).toHaveLength(2);
});

test('after a backup was restored, it has what the service has', async () => {
  const chat = service();
  for (const id of ['a', 'b']) chat.change(id);
  const history = chat.all();
  chat.change('a', { text: 'edited' });
  chat.change('c');
  const { live, room, shown } = await inRoom(chat);
  const second: string[] = [];
  live.openRoom(ROOM, {
    onMessages: (list) => second.push(list.map(({ text }) => text).join(' ')),
  });
  await settle();
  expect(shown.at(-1)).toBe('edited b c');
  chat.restore(2, history);
  // The connection lives on: only the one to the database was lost.
  let requests = chat.requests.length;
  socket().get({ type: 'resync', roomId: null });
  await vi.advanceTimersByTimeAsync(2_000 + 2_000);
  expect(shown.at(-1)).toBe('a b');
  expect(second.at(-1)).toBe('a b');
  expect(chat.requests.length - requests).toBeLessThan(6);
  // The service has to send the numbers again that it has sent before.
  expect(socket().sent.at(-1)).toEqual({ type: 'open', roomId: ROOM });
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 2 });
  socket().get(chat.change('d'));
  await settle();
  expect(shown.at(-1)).toBe('a b d');
  expect(second.at(-1)).toBe('a b d');

  // Now the connection was lost as well.
  socket().onclose?.({ code: 1012, reason: 'restarting' });
  chat.restore(1, history.slice(0, 1));
  await vi.advanceTimersByTimeAsync(8_000);
  socket().accept();
  requests = chat.requests.length;
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 1 });
  await vi.advanceTimersByTimeAsync(4_000);
  socket().get({ type: 'opened', roomId: ROOM, lastNumber: 1 });
  await settle();
  expect(shown.at(-1)).toBe('a');
  expect(second.at(-1)).toBe('a');
  expect(room.hasOlder).toBe(false);
  expect(chat.requests.length - requests).toBeLessThan(6);
});

test('after a backup was restored, a room that is shown many times is opened again only once', async () => {
  const chat = service();
  for (const id of ['a', 'b', 'c']) chat.change(id);
  const history = chat.all().slice(0, 1);
  const { live } = await inRoom(chat);
  const others = Array.from({ length: 4 }, () => live.openRoom(ROOM, { onMessages() {} }));
  await settle();
  chat.restore(1, history);
  socket().onclose?.({ code: 1012, reason: 'restarting' });
  await vi.advanceTimersByTimeAsync(4_000);
  socket().accept();
  const opens = () => socket().sent.filter(({ type }) => type === 'open').length;
  // Every one is answered, as the service does it.
  for (let answered = 0; answered < Math.min(opens(), 50); answered++) {
    socket().get({ type: 'opened', roomId: ROOM, lastNumber: 1 });
    await settle();
  }
  expect(opens()).toBe(2);
  socket().get(chat.change('d'));
  await vi.advanceTimersByTimeAsync(4_000);
  for (const { messages } of others) expect(messages.map(({ id }) => id)).toEqual(['a', 'd']);
});

test('two databases that disagree do not make it ask without a pause', async () => {
  const chat = service();
  chat.change('a');
  await inRoom(chat);
  const requests = chat.requests.length;
  // One replica says that there is more than the lists of the other one have.
  const answer = () => {
    const opens = socket().sent.filter(({ type }) => type === 'open').length;
    if (opens === answered) return;
    answered = opens;
    socket().get({ type: 'opened', roomId: ROOM, lastNumber: 9 });
  };
  let answered = 0;
  for (let i = 0; i < 1_200; i++) {
    answer();
    if (i % 50 === 0) socket().get({ type: 'pong' });
    await vi.advanceTimersByTimeAsync(100);
  }
  expect(chat.requests.length - requests).toBeLessThan(30);
});

test('a list that is older than a change which arrived meanwhile is no restored backup', async () => {
  const chat = service();
  chat.change('a');
  const { shown } = await inRoom(chat);
  const opens = socket().types().length;
  const release = chat.hold();
  socket().get({ type: 'resync', roomId: ROOM });
  await settle();
  socket().get(chat.change('b'));
  socket().get(chat.change('c'));
  release();
  await settle();
  expect(shown.at(-1)).toBe('a b c');
  expect(socket().types()).toHaveLength(opens);
});

test('only reasons of the service are passed on', async () => {
  const chat = service();
  const { states } = connect(chat);
  await settle();
  socket().onclose?.({ code: 1006, reason: 'Received network error or non-101 status code.' });
  await vi.advanceTimersByTimeAsync(4_000);
  socket().onclose?.({ code: 1001, reason: 'a proxy goes away' });
  await vi.advanceTimersByTimeAsync(8_000);
  socket().onclose?.({ code: 1013, reason: 'service_unavailable' });
  expect(states).toEqual(['disconnected', 'disconnected service_unavailable']);
});

const jwt = (sub: string, roomId = 'acme', more = {}) =>
  `x.${Buffer.from(JSON.stringify({ sub, roomId, ...more })).toString('base64url')}.x`;
test('a token of another person ends it before anything is mixed', async () => {
  const chat = service();
  let current = jwt('Zoë ÿ');
  const seen: (string | null)[] = [];
  const { live, states, shown } = await inRoom(chat, {
    token: () => current,
    fetch: (request) => {
      seen.push(request.headers.get('authorization'));
      return chat.fetch(request);
    },
  });
  const count = shown.length;
  // The same person with a newer token, which names the space in another way.
  current = jwt('Zoë ÿ', '019b0000-0000-7000-8000-000000000000', { iat: 5 });
  socket().get({ type: 'resync', roomId: ROOM });
  await settle();
  expect(seen).toHaveLength(2);
  current = jwt('ben');
  chat.change('a');
  socket().get({ type: 'resync', roomId: ROOM });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(states).toEqual(['connected', 'stopped different_identity']);
  expect(live.state).toBe('stopped');
  expect(seen).toHaveLength(2);
  expect(shown).toHaveLength(count);
  expect(sockets).toHaveLength(1);
  expect(socket().isClosed).toBe(true);
});
