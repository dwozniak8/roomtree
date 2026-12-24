import { codeOf, type Identified } from '@roomtree/service-kit';
import type { WebSocket } from 'ws';
import { type Client, type Payload, payloadOf } from './clients.js';
import type { LiveOptions } from './options.js';
import {
  type ClientMessage,
  type CloseCode,
  type CloseReason,
  clientMessage,
  closeCodeOf,
} from './protocol.js';

/** What a waiting message takes besides its content, measured generously. */
const OVERHEAD = 512;
/** Messages of a client that wait for the one before them. After that, no more are read. */
const MAX_QUEUE = 100;
/** The longest time that `setTimeout` can wait. */
const MAX_TIMEOUT = 2 ** 31 - 1;

/** What all connections share. */
export interface Hub {
  options: LiveOptions;
  /** Checks a token. Waits when many are checked at once. */
  identify(token: string): Promise<Identified>;
  /** Whether there is a place for one more connection, and one of this person. */
  hasPlace(userId: string): boolean;
  /** The token was accepted, or is about to be checked: the connection is not silent any more. */
  onFirstMessage(): void;
  onAuthenticated(client: Client): void;
  /** With the close code of the service, or of the client. */
  onEnd(client: Client | undefined, code: number): void;
  onFailure(error: unknown, message: string): void;
  open(client: Client, roomId: string): Promise<void>;
  close(client: Client, roomId: string): void;
  /** Content that waits for clients, in bytes. What several clients wait for counts once. */
  waiting: { bytes: number };
}

export interface Connection {
  end(code: CloseCode, reason: CloseReason): void;
  /** Ends it without waiting for an answer. */
  terminate(): void;
}

type Mutable<T> = { -readonly [Key in keyof T]: T[Key] };

/** One WebSocket, from its first message to its end. */
export function handleConnection(ws: WebSocket, hub: Hub): Connection {
  const { options } = hub;
  const queue: ClientMessage[] = [];
  let client: Mutable<Client> | undefined;
  let acceptedUntil = 0;
  let hasSent = false;
  let isWorking = false;
  let isEnded = false;
  let hasAnswered = true;
  let waitingBytes = 0;
  let expiry: NodeJS.Timeout | undefined;
  let farewell: NodeJS.Timeout | undefined;
  const silence = setTimeout(() => end(4401, 'credentials_required'), options.authenticateMs);
  const heartbeat = setInterval(() => {
    if (!hasAnswered) {
      ws.terminate();
      return;
    }
    hasAnswered = false;
    ws.ping();
  }, options.pingMs);

  function stop(code: number): void {
    if (isEnded) return;
    isEnded = true;
    clearTimeout(silence);
    clearTimeout(expiry);
    clearInterval(heartbeat);
    queue.length = 0;
    if (client) client.isOpen = false;
    // The library waits for longer, which is only for clients with a token.
    else farewell = setTimeout(() => ws.terminate(), options.strangerCloseMs);
    hub.onEnd(client, code);
  }

  function end(code: CloseCode, reason: CloseReason): void {
    if (isEnded) return;
    stop(code);
    // Reads on, or the answer of the client would never arrive.
    ws.resume();
    ws.close(code, reason);
  }

  /** Whether this much may wait for the client. Ends the connection if not. */
  function reserve(bytes: number): boolean {
    if (isEnded) return false;
    const { maxTotalBytes, maxWaitingBytes, reducedWaitingBytes } = options;
    const limit = hub.waiting.bytes > maxTotalBytes ? reducedWaitingBytes : maxWaitingBytes;
    if (waitingBytes + bytes > limit) {
      end(4408, 'too_slow');
      return false;
    }
    waitingBytes += bytes;
    return true;
  }

  function send(payload: Payload): void {
    if (Date.now() >= acceptedUntil) {
      end(4401, 'token_expired');
      return;
    }
    const { length } = payload.data;
    if (!reserve(length + OVERHEAD)) return;
    if (!payload.waiting) hub.waiting.bytes += length;
    payload.waiting += 1;
    ws.send(payload.data, { binary: false }, () => {
      waitingBytes -= length + OVERHEAD;
      payload.waiting -= 1;
      if (!payload.waiting) hub.waiting.bytes -= length;
    });
  }

  function expireAt(time: number): void {
    acceptedUntil = time;
    clearTimeout(expiry);
    const left = time - Date.now();
    expiry =
      left > MAX_TIMEOUT
        ? setTimeout(() => expireAt(time), MAX_TIMEOUT)
        : setTimeout(() => end(4401, 'token_expired'), left);
  }

  async function authenticate(token: string): Promise<void> {
    let identified: Identified;
    try {
      identified = await hub.identify(token);
    } catch (error) {
      const code = codeOf(error);
      const closeCode = closeCodeOf(code);
      if (closeCode === 1013 && !isEnded) hub.onFailure(error, 'Could not check a token');
      end(closeCode, code);
      return;
    }
    if (isEnded) return;
    const { identity, expiresAt, acceptedUntil: until } = identified;
    const { userId, spaceId } = identity.actor;
    if (client && (client.userId !== userId || client.spaceId !== spaceId)) {
      end(4403, 'different_identity');
      return;
    }
    if (!client && !hub.hasPlace(userId)) {
      end(1013, 'service_unavailable');
      return;
    }
    expireAt(until);
    if (!client) {
      client = { userId, spaceId, rooms: new Set(), isOpen: true, send, end };
      hub.onAuthenticated(client);
    }
    send(
      payloadOf({
        type: 'authenticated',
        expiresAt: new Date(expiresAt).toISOString(),
        expiresIn: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
      }),
    );
  }

  async function handle(message: ClientMessage): Promise<void> {
    if (message.type === 'authenticate') return authenticate(message.token);
    if (!client || message.type === 'ping') return;
    const { roomId } = message;
    if (message.type === 'close') hub.close(client, roomId);
    else if (client.rooms.has(roomId) || client.rooms.size < options.maxRooms) {
      await hub.open(client, roomId);
    } else send(payloadOf({ type: 'refused', roomId, code: 'too_many_open_rooms' }));
  }

  /** One after another, so that every message sees the result of those before it. */
  async function work(): Promise<void> {
    if (isWorking) return;
    isWorking = true;
    try {
      for (let next = queue.shift(); next; next = queue.shift()) {
        await handle(next);
        if (ws.isPaused && queue.length < MAX_QUEUE / 2) ws.resume();
      }
    } catch (error) {
      hub.onFailure(error, 'Could not handle a message');
      end(1013, 'internal_error');
    }
    isWorking = false;
  }

  function parse(data: unknown, isBinary: boolean): ClientMessage | undefined {
    if (isBinary) return undefined;
    try {
      return clientMessage.safeParse(JSON.parse(String(data))).data;
    } catch {
      return undefined;
    }
  }

  ws.on('message', (data, isBinary) => {
    if (isEnded) return;
    hasAnswered = true;
    const message = parse(data, isBinary);
    if (!message) end(4400, 'validation_failed');
    else if (!hasSent && message.type !== 'authenticate') end(4401, 'credentials_required');
    else if (message.type === 'ping') {
      // Without waiting for the messages before it: the client asks whether the connection works.
      if (client) send(payloadOf({ type: 'pong' }));
    } else {
      if (!hasSent) {
        hasSent = true;
        clearTimeout(silence);
        hub.onFirstMessage();
      }
      queue.push(message);
      if (queue.length >= MAX_QUEUE) ws.pause();
      void work();
    }
  });
  ws.on('ping', (data) => {
    hasAnswered = true;
    const bytes = data.length + OVERHEAD;
    if (reserve(bytes)) ws.pong(data, false, () => (waitingBytes -= bytes));
  });
  ws.on('pong', () => {
    hasAnswered = true;
  });
  // The library ends the connection itself, for example when a message is too large.
  ws.on('error', () => stop(1009));
  ws.on('close', (code) => {
    stop(code);
    clearTimeout(farewell);
  });
  return { end, terminate: () => ws.terminate() };
}
