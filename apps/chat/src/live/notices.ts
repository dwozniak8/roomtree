import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import type { Database, Db } from '@roomtree/core';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { sleep } from './sleep.js';

/** What one replica tells all of them. It has no content, only what to look for. */
export type Notice =
  /** A message has a new number. The ID finds it also when a later change has replaced the number. */
  | { type: 'change'; roomId: string; spaceId: string; messageId: string; number: number }
  /** A person has read something in the room, or started or stopped following it. */
  | { type: 'person'; roomId: string; userId: string }
  | { type: 'room.deleted'; roomId: string }
  | { type: 'user.deleted'; userId: string };

interface Probe {
  type: typeof PROBE;
  id: string;
  count: number;
}

export interface Subscriber {
  onNotice(notice: Notice): void;
  /** The replica hears notices from now on. What happened before may be missing. */
  onStart(): void;
  onError(error: unknown): void;
}

const CHANNEL = 'roomtree_chat';
const PROBE_MS = 15_000;
const PROBE_LIMIT_MS = 5_000;
/** What a replica sends to itself. The others ignore it. */
const PROBE = 'probe';
const UNHEARD =
  'Notices do not arrive, so nothing is delivered live. DATABASE_URL has to lead directly to PostgreSQL, or to a pooler that keeps one connection for each client';
const [FIRST_WAIT_MS, LONGEST_WAIT_MS] = [100, 5_000];

/** Tells every replica, when the transaction is committed and only then. */
export async function publish(tx: Db, notice: Notice): Promise<void> {
  await tx.execute(sql`select pg_notify(${CHANNEL}, ${JSON.stringify(notice)})`);
}

/** Hears what the replicas publish, on a connection of its own, and connects again when it fails. */
export function subscribe(
  db: Database,
  subscriber: Subscriber,
  {
    probeMs = PROBE_MS,
    probeLimitMs = PROBE_LIMIT_MS,
  }: { probeMs?: number | undefined; probeLimitMs?: number | undefined } = {},
): { close(): Promise<void> } {
  const controller = new AbortController();
  const { signal } = controller;
  const { connectionString } = db.$client.options;

  /** Returns or throws when the connection has ended. */
  async function listen(onListening: () => void): Promise<void> {
    const client = new pg.Client({
      connectionString,
      connectionTimeoutMillis: probeLimitMs,
      query_timeout: probeLimitMs,
      keepAlive: true,
    });
    const lost = new AbortController();
    const end = () => lost.abort();
    client.on('error', end).on('end', end);
    const id = randomUUID();
    let heard = 0;
    let onHeard = () => {};
    client.on('notification', ({ payload = '' }) => {
      try {
        const notice: Notice | Probe = JSON.parse(payload);
        if (notice.type !== PROBE) subscriber.onNotice(notice);
        else if (notice.id === id) {
          heard = Math.max(heard, notice.count);
          onHeard();
        }
      } catch (error) {
        subscriber.onError(error);
      }
    });
    const either = AbortSignal.any([signal, lost.signal]);

    /**
     * Sends a notice to itself over the pool. A pooler can answer to `listen` and still lose
     * everything that comes later, which nothing else would show.
     */
    async function probe(count: number): Promise<void> {
      const payload: Probe = { type: PROBE, id, count };
      try {
        await db.$client.query({
          text: 'select pg_notify($1, $2)',
          values: [CHANNEL, JSON.stringify(payload)],
          // The types of the library do not know this option.
          ...{ query_timeout: probeLimitMs },
        });
      } catch {
        // The pool is busy or its connections are lost. This says nothing about the notices.
        return;
      }
      const isHeard = () => heard >= count;
      if (isHeard() || either.aborted) return;
      const waiting = new AbortController();
      onHeard = () => isHeard() && waiting.abort();
      await sleep(probeLimitMs, AbortSignal.any([either, waiting.signal]));
      if (!isHeard() && !either.aborted) throw new Error(UNHEARD);
    }

    try {
      await client.connect();
      await client.query(`listen ${CHANNEL}`);
      await probe(1);
      if (either.aborted) return;
      onListening();
      for (let count = 2; !either.aborted; count++) {
        await sleep(probeMs, either);
        // A lost network does not end a connection. Only a question without an answer shows it.
        if (!either.aborted) await client.query('select 1');
        if (!either.aborted) await probe(count);
      }
    } finally {
      // Does not wait for a server that does not answer.
      await Promise.race([client.end().catch(() => {}), setTimeout(1_000)]);
    }
  }

  const run = async () => {
    let waitMs = FIRST_WAIT_MS;
    while (!signal.aborted) {
      try {
        await listen(() => {
          waitMs = FIRST_WAIT_MS;
          subscriber.onStart();
        });
        if (!signal.aborted) subscriber.onError(new Error('The connection for notices has ended'));
      } catch (error) {
        subscriber.onError(error);
      }
      await sleep(waitMs, signal);
      waitMs = Math.min(waitMs * 2, LONGEST_WAIT_MS);
    }
  };
  const done = run();
  return {
    close: () => {
      controller.abort();
      return done;
    },
  };
}
