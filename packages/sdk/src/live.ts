import { notify } from './callback.js';
import type { paths, UnreadRoom } from './chat-schema.js';
import { createTypedClient } from './client.js';
import type { ClientMessage, ServerMessage } from './live-protocol.js';
import { type LiveRoom, type LiveRoomOptions, Room } from './live-room.js';
import { Unread } from './live-unread.js';
import { limited, randomDelay, Work } from './live-work.js';

/**
 * - `connecting`: for the first time
 * - `connected`: changes arrive
 * - `disconnected`: the connection was lost or could not be made, and it is tried again
 * - `stopped`: for good, because the service refuses this user, or after `close()`
 */
export type LiveState = 'connecting' | 'connected' | 'disconnected' | 'stopped';

/** The part of a WebSocket that is used here. */
export interface LiveSocket {
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export interface LiveOptions {
  /** Address of chat, such as `https://chat.example.com`. */
  baseUrl: string;
  /**
   * Returns a user token from your backend. It is called for every request and connection, and about
   * 45 seconds before the token of the connection expires. Cache the token, but renew it before
   * its last minute. A token of another person ends the connection: call `close()` and open a new
   * one when somebody else signs in.
   */
  token: () => string | Promise<string>;
  /**
   * `reason` is the name of an error when the service has ended the connection. Every attempt that
   * ends with a reason is a call, so `disconnected` can come several times. After `invalid_token`,
   * `token` has to return another one.
   */
  onState?: ((state: LiveState, reason: string) => void) | undefined;
  /** Gets all followed rooms with something unread, whenever that has changed. */
  onUnread?: ((rooms: UnreadRoom[]) => void) | undefined;
  /** Replaces the global `fetch`. */
  fetch?: ((request: Request) => Promise<Response>) | undefined;
  /** Replaces the global `WebSocket`. */
  WebSocket?: (new (url: string) => LiveSocket) | undefined;
  /** The first pause after a failure is a random time up to this. The next ones grow. */
  retryDelayMs?: number | undefined;
}

export interface LiveChat {
  readonly state: LiveState;
  /** Loads the newest messages of a room and keeps them up to date. */
  openRoom(roomId: string, options: LiveRoomOptions): LiveRoom;
  /** Ends the connection and closes all rooms. No function is called after this. */
  close(): void;
}

/** How long it may take to connect, with the token. */
const CONNECT_MS = 30_000;
/** After this much silence, the client asks whether the connection still works. */
const SILENCE_MS = 30_000;
const ANSWER_MS = 10_000;
/** After a connection that lasted this long, the next pause is short again. */
const GOOD_MS = 10_000;
/** Services accept a token for another 30 seconds after it has expired. */
const RENEW_BEFORE_MS = 45_000;
const LONGEST_TIMER_MS = 2 ** 31 - 1;
/** The codes whose reason comes from the service. With others, it can be a text of the network. */
const SERVICE_CODES = [1012, 1013, 4400, 4401, 4403, 4408];
/** The user is disabled or deleted, or the token has changed to another user or space. */
const REFUSED = 4403;
/** The token is not accepted, for example because your server has a new key. */
const TOKEN_REFUSED = 4401;

/** Opens a live connection to chat, and opens it again whenever it is lost. */
export function connectChat(options: LiveOptions): LiveChat {
  const { baseUrl, onState, onUnread, retryDelayMs = 2_000 } = options;
  const chat = createTypedClient<paths>({ baseUrl, token, fetch: options.fetch });
  const work = new Work(retryDelayMs);
  const rooms = new Map<string, Set<Room>>();
  const unread = onUnread && new Unread(chat, work, onUnread, () => state !== 'stopped');
  /** Where the numbers stood when the service was asked to open a room. It answers in order. */
  const asked = new Map<string, Map<Room, number>[]>();
  let identity: string | undefined;
  let state: LiveState = 'connecting';
  let failures = 0;
  let lastCode = 0;
  let connection: Connection | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  /** Rooms and counts of two people must never get into one another. */
  async function token(): Promise<string> {
    const next = await options.token();
    if (state === 'stopped') throw new Error('The connection is closed');
    const own = identityOf(next);
    if (own !== undefined && identity !== undefined && own !== identity) {
      stop('different_identity');
      throw new Error('The token is of another person');
    }
    identity ??= own;
    return next;
  }

  function askToOpen(roomId: string): void {
    if (!connection) return;
    const known = [...(rooms.get(roomId) ?? [])].map((room) => [room, room.lastKnown] as const);
    if (!connection.send({ type: 'open', roomId })) return;
    asked.set(roomId, [...(asked.get(roomId) ?? []), new Map(known)]);
  }

  /** The service has gone back, so nothing that is known of the room counts any more. */
  function reopen(roomId: string): void {
    for (const room of rooms.get(roomId) ?? []) room.reset();
    for (const known of asked.get(roomId) ?? []) known.clear();
    // The service leaves out the numbers that it has sent already.
    askToOpen(roomId);
  }

  function setState(next: LiveState, reason = ''): void {
    if (state === next && !reason) return;
    state = next;
    notify(() => onState?.(next, reason), undefined);
  }

  function connect(): void {
    clearTimeout(retry);
    const started = Date.now();
    asked.clear();
    connection = openConnection(options, token, {
      onReady() {
        setState('connected');
        for (const roomId of rooms.keys()) askToOpen(roomId);
        unread?.load();
        work.hurry();
      },
      onMessage: receive,
      onEnd(code, reason) {
        connection = undefined;
        if (code === REFUSED) {
          stop(reason);
          return;
        }
        const wasGood = state === 'connected' && Date.now() - started > GOOD_MS;
        // The service answers, so a new token is tried soon. If that one fails too, the pauses grow.
        const isNews = code === TOKEN_REFUSED && lastCode !== TOKEN_REFUSED;
        failures = wasGood || isNews ? 0 : failures + 1;
        lastCode = code;
        setState('disconnected', reason);
        retry = setTimeout(connect, randomDelay(retryDelayMs, failures));
      },
    });
  }

  function receive(message: ServerMessage): void {
    if (message.type === 'unread') {
      const { type: _, ...room } = message;
      unread?.set(room);
    } else if (message.type === 'resync') {
      const { roomId } = message;
      if (roomId === null) void resyncAll();
      else for (const room of rooms.get(roomId) ?? []) room.resync();
    } else if ('roomId' in message) {
      const isAnswer = message.type === 'opened' || message.type === 'refused';
      const known = isAnswer ? asked.get(message.roomId)?.shift() : undefined;
      const own = [...(rooms.get(message.roomId) ?? [])];
      if (message.type === 'opened') {
        const { lastNumber } = message;
        if (own.some((room) => lastNumber < (known?.get(room) ?? 0))) reopen(message.roomId);
      }
      for (const room of own) {
        if (message.type === 'opened') room.opened(message.lastNumber);
        else if (message.type === 'change') room.change(message.number, message.message);
        else if (message.type === 'refused') room.end(message.code);
        else if (message.type === 'closed') room.end('room_not_found');
      }
      if (message.type === 'closed') unread?.remove(message.roomId);
    }
  }

  /** Every client of a service gets this at the same time, so they wait for different times. */
  async function resyncAll(): Promise<void> {
    await work.pause(Math.random() * retryDelayMs);
    if (state === 'stopped') return;
    unread?.load();
    for (const room of [...rooms.values()].flatMap((own) => [...own])) room.resync();
  }

  function stop(reason?: string): void {
    clearTimeout(retry);
    removeListener?.('online', onOnline);
    if (reason !== undefined) setState('stopped', reason);
    state = 'stopped';
    connection?.end();
    connection = undefined;
    for (const room of [...rooms.values()].flatMap((own) => [...own])) room.close();
    work.hurry();
  }

  const onOnline = () => {
    if (connection) connection.check();
    else connect();
  };
  const { addEventListener: addListener, removeEventListener: removeListener } =
    globalThis as Partial<Record<'addEventListener' | 'removeEventListener', Listen>>;
  addListener?.('online', onOnline);
  connect();

  return {
    get state() {
      return state;
    },
    openRoom(roomId, roomOptions) {
      if (state === 'stopped') throw new Error('The connection is closed');
      const id = roomId.toLowerCase();
      const onEnd = () => {
        const own = rooms.get(id);
        own?.delete(room);
        if (own?.size) return;
        rooms.delete(id);
        connection?.send({ type: 'close', roomId: id });
      };
      const room = new Room(id, chat, work, roomOptions, onEnd, () => reopen(id));
      rooms.set(id, (rooms.get(id) ?? new Set()).add(room));
      askToOpen(id);
      // Without waiting for the connection, so that there is something to read.
      room.load();
      return room;
    },
    close: () => stop(),
  };
}

type Listen = (type: 'online', listener: () => void) => void;

interface Connection {
  /** Does nothing before the connection is ready. Returns whether it was. */
  send(message: ClientMessage): boolean;
  /** Asks whether it still works. */
  check(): void;
  /** Ends it without calling `onEnd`. */
  end(): void;
}

interface Handlers {
  onReady(): void;
  onMessage(message: ServerMessage): void;
  /** The connection has ended, or there was none. */
  onEnd(code: number, reason: string): void;
}

/** One connection, from the token to its end. */
function openConnection(
  options: LiveOptions,
  getToken: () => Promise<string>,
  handlers: Handlers,
): Connection {
  const Socket =
    options.WebSocket ?? (globalThis as { WebSocket?: LiveOptions['WebSocket'] }).WebSocket;
  if (!Socket) throw new Error('There is no WebSocket here. Pass one in the options.');
  let socket: LiveSocket | undefined;
  let isReady = false;
  let isEnded = false;
  let renewal: ReturnType<typeof setTimeout> | undefined;
  /** For what has to happen next: the connection is ready, or something arrives. */
  let deadline = setTimeout(() => fail(), CONNECT_MS);

  const write = (message: ClientMessage) => socket?.send(JSON.stringify(message));

  function end(): void {
    isEnded = true;
    clearTimeout(deadline);
    clearTimeout(renewal);
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    // Closing a socket that is not open yet is an error, which nobody has to see.
    socket.onerror = () => {};
    socket.close();
  }

  /** Does not wait for the socket: when the network is gone, it can take minutes to notice. */
  function fail(code = 0, reason = ''): void {
    if (isEnded) return;
    end();
    handlers.onEnd(code, reason);
  }

  async function authenticate(): Promise<void> {
    const token = await limited(ANSWER_MS, getToken);
    if (!isEnded) write({ type: 'authenticate', token });
  }

  function renewIn(ms: number): void {
    clearTimeout(renewal);
    const renew = () => authenticate().catch(() => renewIn(5_000));
    renewal = setTimeout(renew, Math.min(ms, LONGEST_TIMER_MS));
  }

  function check(): void {
    if (!isReady || isEnded) return;
    clearTimeout(deadline);
    write({ type: 'ping' });
    deadline = setTimeout(() => fail(), ANSWER_MS);
  }

  function expectSomething(): void {
    clearTimeout(deadline);
    deadline = setTimeout(check, SILENCE_MS);
  }

  function receive(data: unknown): void {
    const message = JSON.parse(String(data)) as ServerMessage;
    if (message.type !== 'authenticated') {
      if (isReady) expectSomething();
      handlers.onMessage(message);
      return;
    }
    const leftMs = message.expiresIn * 1000;
    if (!Number.isFinite(leftMs)) throw new Error('The answer is not from the service');
    renewIn(Math.max(leftMs - RENEW_BEFORE_MS, leftMs / 2, 1_000));
    expectSomething();
    if (isReady) return;
    isReady = true;
    handlers.onReady();
  }

  async function start(create: NonNullable<LiveOptions['WebSocket']>): Promise<void> {
    // Before the socket: the service only waits for a short time.
    const token = await getToken();
    if (isEnded) return;
    socket = new create(addressOf(options.baseUrl));
    socket.onopen = () => write({ type: 'authenticate', token });
    socket.onmessage = ({ data }) => {
      try {
        receive(data);
      } catch {
        fail();
      }
    };
    socket.onclose = ({ code, reason }) => fail(code, SERVICE_CODES.includes(code) ? reason : '');
    socket.onerror = () => {};
  }
  start(Socket).catch(() => fail());

  const send = (message: ClientMessage) => {
    if (isReady && !isEnded) write(message);
    return isReady && !isEnded;
  };
  return { send, check, end };
}

/**
 * Whom a token is for, only to compare it. Undefined when that cannot be read from it. The space is
 * not compared: it has several names, and only the service knows them.
 */
function identityOf(token: string): string | undefined {
  try {
    const base64 = token.split('.')[1]?.replaceAll('-', '+').replaceAll('_', '/') ?? '';
    const { sub } = JSON.parse(atob(base64));
    return typeof sub === 'string' ? sub : undefined;
  } catch {
    return undefined;
  }
}

function addressOf(baseUrl: string): string {
  const { location } = globalThis as { location?: { href: string } };
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/v1/live`, location?.href);
  return url.href.replace(/^http/, 'ws');
}
