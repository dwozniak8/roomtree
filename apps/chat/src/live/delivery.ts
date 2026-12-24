import { type Database, roomReaders, unwelcomeUsers } from '@roomtree/core';
import pLimit from 'p-limit';
import { toBody } from '../bodies.js';
import { type Databases, loadById } from '../messages.js';
import { lastNumberOf } from '../numbers.js';
import { type Client, type Clients, type Payload, payloadOf } from './clients.js';
import type { LiveOptions } from './options.js';
import { sleep } from './sleep.js';

interface Change {
  messageId: string;
  number: number;
}

/** A room that someone has open here. Its work is done in order, one turn after another. */
interface Room {
  id: string;
  /** Who has it open. They get the changes after this number. */
  members: Map<Client, number>;
  /** Who waits for an answer to `open`, and how to say that it was sent. */
  opens: Map<Client, () => void>;
  changes: Change[];
  /** Changes were dropped, so the members have to ask for them. */
  isBehind: boolean;
  /** The members may have lost access, although nothing has changed in chat. */
  isDoubtful: boolean;
  /** Has a turn, or waits for one. */
  isBusy: boolean;
}

export interface Context {
  dbs: Databases;
  clients: Clients;
  options: LiveOptions;
  onFailure: (error: unknown, message: string) => void;
}

/**
 * Sends the changes of rooms to those who have them open. Every time, `core` says who can still
 * read the room, after the messages were loaded and right before they are sent.
 */
export function createDelivery({ dbs, clients, options, onFailure }: Context) {
  const rooms = new Map<string, Room>();
  /** The room that a client waits for. It has only one at a time. */
  const waiting = new Map<Client, Room>();
  // Every room does a small part of its work and goes to the end of the line.
  const line = pLimit(options.roomsAtOnce);
  const running = new Set<Promise<void>>();
  const stopped = new AbortController();

  /** Does the work of a room, if there is any, when it is its turn. */
  function wake(room: Room): void {
    const { members, opens, changes, isBehind, isDoubtful, isBusy } = room;
    if (isBusy || stopped.signal.aborted) return;
    if (!members.size && !opens.size) rooms.delete(room.id);
    else if (opens.size || changes.length || isBehind || isDoubtful) {
      room.isBusy = true;
      const work = run(room).finally(() => {
        running.delete(work);
        room.isBusy = false;
        wake(room);
      });
      running.add(work);
    }
  }

  async function run(room: Room): Promise<void> {
    const [first, longest] = options.retryMs;
    for (let waitMs = first; !stopped.signal.aborted; waitMs = Math.min(waitMs * 2, longest)) {
      try {
        await line(() => (stopped.signal.aborted ? undefined : takeTurn(room)));
        return;
      } catch (error) {
        onFailure(error, 'Could not deliver changes');
        // Too old when the databases work again: the clients ask for all that they missed.
        room.changes = [];
        room.isBehind = true;
      }
      await sleep(waitMs, stopped.signal);
    }
  }

  async function takeTurn(room: Room): Promise<void> {
    const { isBehind } = room;
    room.isBehind = false;
    room.isDoubtful = false;
    const { ready, rest } = await load(
      dbs.db,
      room.id,
      room.changes.splice(0, options.changesPerTurn),
    );
    const opens = [...room.opens.keys()];
    const lastNumber = opens.length ? await lastNumberOf(dbs.db, room.id) : 0;
    const users = new Set([...room.members.keys(), ...opens].map(({ userId }) => userId));
    const access = await roomReaders(dbs.core, room.id, [...users]);

    // Until the next `await`, nothing can change who has access.
    room.changes.unshift(...rest);
    const readers = new Set(access?.readers.map(({ userId }) => userId));
    const canRead = ({ userId, spaceId }: Client) =>
      spaceId === access?.spaceId && readers.has(userId);
    const [resync, closed, opened] = [
      payloadOf({ type: 'resync', roomId: room.id }),
      payloadOf({ type: 'closed', roomId: room.id }),
      payloadOf({ type: 'opened', roomId: room.id, lastNumber }),
    ];
    const lost: Client[] = [];
    for (const [client, from] of room.members) {
      if (canRead(client)) {
        if (isBehind) client.send(resync);
        for (const { number, payload } of ready) if (number > from) client.send(payload);
      } else {
        leave(room, client);
        client.send(closed);
        lost.push(client);
      }
    }
    const refused: Client[] = [];
    for (const client of opens) {
      // It can have ended meanwhile.
      if (!room.opens.has(client)) continue;
      if (canRead(client)) {
        // Every change up to `lastNumber` can be in the lists now, and every later one follows.
        room.members.set(client, lastNumber);
        client.rooms.add(room.id);
        client.send(opened);
        answered(room, client);
      } else refused.push(client);
    }

    if (!lost.length && !refused.length) return;
    const away = new Set([...lost, ...refused].map(({ userId }) => userId));
    for (const userId of await unwelcomeUsers(dbs.core, [...away])) {
      for (const client of clients.ofPerson(userId)) client.end(4403, 'user_disabled');
    }
    const answer = payloadOf({ type: 'refused', roomId: room.id, code: 'room_not_found' });
    for (const client of refused) {
      client.send(answer);
      answered(room, client);
    }
  }

  function leave(room: Room, client: Client): void {
    room.members.delete(client);
    client.rooms.delete(room.id);
  }

  function answered(room: Room, client: Client): void {
    waiting.delete(client);
    const done = room.opens.get(client);
    room.opens.delete(client);
    done?.();
  }

  return {
    /** Resolves when the client has its answer. */
    open: (client: Client, roomId: string) =>
      new Promise<void>((resolve) => {
        const room = rooms.get(roomId) ?? {
          ...{ id: roomId, members: new Map(), opens: new Map(), changes: [] },
          ...{ isBehind: false, isDoubtful: false, isBusy: false },
        };
        rooms.set(roomId, room);
        room.opens.set(client, resolve);
        waiting.set(client, room);
        wake(room);
      }),
    close(client: Client, roomId: string): void {
      const room = rooms.get(roomId);
      if (!room) return;
      leave(room, client);
      wake(room);
    },
    /** For a connection that has ended. */
    forget(client: Client): void {
      const room = waiting.get(client);
      if (room) answered(room, client);
      for (const roomId of client.rooms) this.close(client, roomId);
      if (room) wake(room);
    },
    change(roomId: string, change: Change): void {
      const room = rooms.get(roomId);
      if (!room) return;
      room.changes.push(change);
      if (room.changes.length > options.maxChanges) {
        room.changes = [];
        room.isBehind = true;
      }
      wake(room);
    },
    /** Asks `core` again who can read the room. */
    check(roomId: string): void {
      const room = rooms.get(roomId);
      if (!room) return;
      room.isDoubtful = true;
      wake(room);
    },
    async stop(): Promise<void> {
      stopped.abort();
      await Promise.all(running);
    },
  };
}

/** The changes with their messages as they are now, and those that are too much for one turn. */
async function load(
  db: Database,
  roomId: string,
  changes: Change[],
): Promise<{ ready: { number: number; payload: Payload }[]; rest: Change[] }> {
  if (!changes.length) return { ready: [], rest: [] };
  const ids = [...new Set(changes.map(({ messageId }) => messageId))];
  const { items, more } = await loadById(db, ids);
  const messages = new Map(items.map((message) => [message.id, toBody(message)]));
  // Those that are not here do not exist any more, but only up to the last one that is.
  const loaded = more && items.length ? ids.indexOf(items.at(-1)?.id as string) + 1 : ids.length;
  const later = new Set(ids.slice(loaded));
  const next = changes.findIndex(({ messageId }) => later.has(messageId));
  const end = next < 0 ? changes.length : next;
  const ready = changes.slice(0, end).flatMap(({ messageId, number }) => {
    const message = messages.get(messageId);
    if (!message) return [];
    return { number, payload: payloadOf({ type: 'change', roomId, number, message }) };
  });
  return { ready, rest: changes.slice(end) };
}
