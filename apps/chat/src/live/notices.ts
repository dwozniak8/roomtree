import { setTimeout as sleep } from 'node:timers/promises';
import type { Database, Db } from '@roomtree/core';
import { sql } from 'drizzle-orm';
import pg from 'pg';

/** What one replica tells all of them. It has no content, only what to look for. */
export type Notice =
  /** A message has a new number. The ID finds it also when a later change has replaced the number. */
  | { type: 'change'; roomId: string; spaceId: string; messageId: string; number: number }
  /** A person has read something in the room, or started or stopped following it. */
  | { type: 'person'; roomId: string; userId: string }
  | { type: 'room.deleted'; roomId: string }
  | { type: 'user.deleted'; userId: string };

export interface Subscriber {
  onNotice(notice: Notice): void;
  /** The replica hears notices from now on. What happened before may be missing. */
  onStart(): void;
  onError(error: unknown): void;
}

const CHANNEL = 'roomtree_chat';
const PROBE_MS = 15_000;
const PROBE_LIMIT_MS = 5_000;
const [FIRST_WAIT_MS, LONGEST_WAIT_MS] = [100, 5_000];

/** Tells every replica, when the transaction is committed and only then. */
export async function publish(tx: Db, notice: Notice): Promise<void> {
  await tx.execute(sql`select pg_notify(${CHANNEL}, ${JSON.stringify(notice)})`);
}

/** Hears what the replicas publish, on a connection of its own, and connects again when it fails. */
export function subscribe(
  db: Database,
  subscriber: Subscriber,
  { probeMs = PROBE_MS }: { probeMs?: number | undefined } = {},
): { close(): Promise<void> } {
  const controller = new AbortController();
  const { signal } = controller;
  const { connectionString } = db.$client.options;

  /** Returns or throws when the connection has ended. */
  async function listen(onListening: () => void): Promise<void> {
    const client = new pg.Client({
      connectionString,
      connectionTimeoutMillis: PROBE_LIMIT_MS,
      query_timeout: PROBE_LIMIT_MS,
      keepAlive: true,
    });
    const lost = new AbortController();
    const end = () => lost.abort();
    client.on('error', end).on('end', end);
    client.on('notification', ({ payload = '' }) => {
      let notice: Notice;
      try {
        notice = JSON.parse(payload);
      } catch (error) {
        subscriber.onError(error);
        return;
      }
      subscriber.onNotice(notice);
    });
    try {
      await client.connect();
      await client.query(`listen ${CHANNEL}`);
      onListening();
      const either = AbortSignal.any([signal, lost.signal]);
      while (!either.aborted) {
        await sleep(probeMs, undefined, { signal: either }).catch(() => {});
        // A lost network does not end a connection. Only a question without an answer shows it.
        if (!either.aborted) await client.query('select 1');
      }
    } finally {
      // Does not wait for a server that does not answer.
      await Promise.race([client.end().catch(() => {}), sleep(1_000)]);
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
      await sleep(waitMs, undefined, { signal }).catch(() => {});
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
