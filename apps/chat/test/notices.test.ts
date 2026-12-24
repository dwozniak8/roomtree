import { randomUUID } from 'node:crypto';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { createDatabase, type Database } from '@roomtree/core';
import { emptyDatabase } from '@roomtree/testing';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type Notice, publish, subscribe } from '../src/live/notices.js';

let db: Database;
const closing: (() => Promise<unknown>)[] = [];
beforeEach(async () => {
  db = createDatabase(await emptyDatabase());
});
afterEach(async () => {
  for (const close of closing.splice(0)) await close();
  await db.$client.end();
});

const notice = (number: number): Notice => ({
  type: 'change',
  roomId: 'room',
  spaceId: 'space',
  messageId: 'message',
  number,
});

/** One replica that listens. `starts` counts how often it began to. */
async function replica(options: { probeMs?: number } = {}) {
  const heard: Notice[] = [];
  let starts = 0;
  const { close } = subscribe(
    db,
    {
      onNotice: (one) => heard.push(one),
      onStart: () => {
        starts += 1;
      },
      onError: () => {},
    },
    options,
  );
  closing.push(close);
  await expect.poll(() => starts).toBe(1);
  return { heard, starts: () => starts, close };
}

const listeners = async () => {
  const { rows } = await db.$client.query(
    "select pid from pg_stat_activity where datname = current_database() and query ilike 'listen%'",
  );
  return rows.map(({ pid }) => pid as number);
};

test('every replica hears what was committed, in that order, and nothing else', async () => {
  const [one, two] = [await replica(), await replica()];
  await expect(
    db.transaction(async (tx) => {
      await publish(tx, notice(1));
      throw new Error('failed');
    }),
  ).rejects.toThrow('failed');
  const first = await db.$client.connect();
  await first.query('begin');
  await first.query("select pg_notify('roomtree_chat', $1)", [JSON.stringify(notice(3))]);
  await publish(db, notice(2));
  await first.query('commit');
  first.release();
  for (const { heard } of [one, two]) {
    await expect.poll(() => heard).toEqual([notice(2), notice(3)]);
  }
});

test('the longest user ID fits', async () => {
  const { heard } = await replica();
  const long: Notice = { type: 'person', roomId: randomUUID(), userId: '\u0001'.repeat(255) };
  await publish(db, long);
  await expect.poll(() => heard).toEqual([long]);
});

test('after losing its connection, a replica listens again and says so', async () => {
  const { heard, starts } = await replica();
  for (const round of [2, 3]) {
    const [pid] = await listeners();
    await db.$client.query('select pg_terminate_backend($1)', [pid]);
    await expect.poll(starts).toBe(round);
    await publish(db, notice(round));
    await expect.poll(() => heard.at(-1)).toEqual(notice(round));
  }
});

test('a network that is lost without a word is noticed', async () => {
  const { hostname, port } = new URL(db.$client.options.connectionString as string);
  let isLost = false;
  const links = new Set<Socket>();
  const proxy = createServer((client) => {
    // What was connected when the network was lost stays silent. Later connections work.
    const server = connect(Number(port), hostname);
    let isDead = false;
    const link = { client, server };
    for (const [from, to] of [
      [link.client, link.server],
      [link.server, link.client],
    ] as const) {
      links.add(from);
      from.on('error', () => {}).on('close', () => to.destroy());
      from.on('data', (data) => {
        isDead ||= isLost;
        if (!isDead) to.write(data);
      });
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const through = new URL(db.$client.options.connectionString as string);
  through.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const direct = db;
  db = createDatabase(through.toString());
  try {
    const { heard, starts } = await replica({ probeMs: 100 });
    isLost = true;
    await publish(direct, notice(1));
    await expect.poll(() => links.size, { timeout: 15_000 }).toBeGreaterThan(2);
    isLost = false;
    await expect.poll(starts, { timeout: 15_000 }).toBe(2);
    await publish(direct, notice(2));
    await expect.poll(() => heard).toEqual([notice(2)]);
  } finally {
    for (const close of closing.splice(0)) await close();
    await db.$client.end();
    db = direct;
    for (const link of links) link.destroy();
    proxy.close();
  }
});

test('nothing is left open after closing', async () => {
  const { close } = await replica();
  await close();
  await expect.poll(listeners).toEqual([]);
});
