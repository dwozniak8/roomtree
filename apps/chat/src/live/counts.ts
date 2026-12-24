import { roomReaders } from '@roomtree/core';
import pLimit from 'p-limit';
import { unreadOf } from '../following.js';
import { type Payload, payloadOf } from './clients.js';
import type { Context } from './delivery.js';
import { sleep } from './sleep.js';

/** A room in which something was sent or read. */
interface Room {
  id: string;
  /** Set to its space when everyone who follows it has to be counted. */
  spaceId: string | undefined;
  /** When everyone can be counted again. */
  notBefore: number;
  /** People who are counted at once, because they did something themselves. */
  people: Set<string>;
  isBusy: boolean;
  timer: NodeJS.Timeout | undefined;
}

/** Counting for everyone may take this part of the time. */
const SHARE = 1 / 5;

/** Sends unread counts to the people who follow a room, whether they have it open or not. */
export function createCounts({ dbs, clients, options, onFailure }: Context) {
  const rooms = new Map<string, Room>();
  const line = pLimit(options.countsAtOnce);
  const running = new Set<Promise<void>>();
  const stopped = new AbortController();

  function roomOf(id: string): Room {
    const room = rooms.get(id) ?? {
      ...{ id, spaceId: undefined, notBefore: 0, people: new Set() },
      ...{ isBusy: false, timer: undefined },
    };
    rooms.set(id, room);
    return room;
  }

  /** Counts now, or later, or forgets the room. */
  function wake(room: Room): void {
    if (room.isBusy || stopped.signal.aborted) return;
    clearTimeout(room.timer);
    const waitMs = room.notBefore - Date.now();
    if (room.people.size || (room.spaceId && waitMs <= 0)) {
      room.isBusy = true;
      const work = run(room).finally(() => {
        running.delete(work);
        room.isBusy = false;
        wake(room);
      });
      running.add(work);
    } else if (waitMs > 0) room.timer = setTimeout(() => wake(room), waitMs);
    else rooms.delete(room.id);
  }

  async function run(room: Room): Promise<void> {
    const [first, longest] = options.retryMs;
    for (let waitMs = first; !stopped.signal.aborted; waitMs = Math.min(waitMs * 2, longest)) {
      const people = room.people;
      const spaceId = room.notBefore <= Date.now() ? room.spaceId : undefined;
      room.people = new Set();
      if (spaceId) room.spaceId = undefined;
      try {
        await line(() => (stopped.signal.aborted ? undefined : count(room, people, spaceId)));
        return;
      } catch (error) {
        onFailure(error, 'Could not count unread messages');
        room.spaceId ??= spaceId;
        for (const userId of people) room.people.add(userId);
      }
      await sleep(waitMs, stopped.signal);
    }
  }

  async function count(
    room: Room,
    people: Set<string>,
    spaceId: string | undefined,
  ): Promise<void> {
    const start = Date.now();
    const users = new Set([...people, ...(spaceId ? clients.inSpace(spaceId).keys() : [])]);
    const access = await roomReaders(dbs.core, room.id, [...users]);
    if (!access?.readers.length) return;
    const counts = await unreadOf(dbs.db, room.id, access.readers, [...people]);
    // Again, right before they are sent: someone can have lost access while they were counted.
    const now = await roomReaders(
      dbs.core,
      room.id,
      counts.map(({ userId }) => userId),
    );
    const readers = new Set(now?.readers.map(({ userId }) => userId));
    const connected = clients.inSpace(access.spaceId);
    // Many people have the same counts.
    const payloads = new Map<string, Payload>();
    for (const { userId, ...unread } of counts) {
      if (!readers.has(userId)) continue;
      const key = `${unread.unreadCount} ${unread.mentionCount} ${unread.lastNumber}`;
      const payload = payloads.get(key) ?? payloadOf({ type: 'unread', ...unread });
      payloads.set(key, payload);
      for (const client of connected.get(userId) ?? []) client.send(payload);
    }
    if (spaceId) {
      const end = Date.now();
      room.notBefore = end + Math.max(options.countMs, (end - start) / SHARE);
    }
  }

  return {
    /** Something has changed in a room. */
    everyone(roomId: string, spaceId: string): void {
      if (!clients.inSpace(spaceId).size) return;
      const room = roomOf(roomId);
      room.spaceId = spaceId;
      wake(room);
    },
    /** Someone has read something, or started or stopped to follow a room. */
    person(roomId: string, userId: string): void {
      if (!clients.ofPerson(userId).length) return;
      const room = roomOf(roomId);
      room.people.add(userId);
      wake(room);
    },
    async stop(): Promise<void> {
      stopped.abort();
      for (const { timer } of rooms.values()) clearTimeout(timer);
      await Promise.all(running);
    },
  };
}
