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
async function replica(options: { probeMs?: number; probeLimitMs?: number } = {}) {
  const heard: Notice[] = [];
  const errors: string[] = [];
  let starts = 0;
  const { close } = subscribe(
    db,
    {
      onNotice: (one) => heard.push(one),
      onStart: () => {
        starts += 1;
      },
      onError: (error) => errors.push(String(error)),
    },
    options,
  );
  closing.push(close);
  await expect.poll(() => starts).toBe(1);
  return { heard, errors, starts: () => starts, close };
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
  const links = new Set<Socket>();
  const dead = new Set<Socket>();
  const proxy = createServer((client) => {
    const server = connect(Number(port), hostname);
    const link = { client, server };
    for (const [from, to] of [
      [link.client, link.server],
      [link.server, link.client],
    ] as const) {
      links.add(from);
      from.on('error', () => {}).on('close', () => to.destroy());
      from.on('data', (data) => {
        if (!dead.has(from)) to.write(data);
      });
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const through = new URL(db.$client.options.connectionString as string);
  through.host = `127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const direct = db;
  db = createDatabase(through.toString());
  try {
    const { heard, errors, starts } = await replica({ probeMs: 1_000, probeLimitMs: 2_000 });
    // What is connected stays silent from now on, also in the pool. Later connections work.
    for (const link of links) dead.add(link);
    await publish(direct, notice(1));
    await expect.poll(starts).toBe(2);
    // This has nothing to do with a pooler.
    expect(errors.join()).not.toContain('DATABASE_URL');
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

test('a pooler that loses the notices is an error with an explanation', async () => {
  const { hostname, port } = new URL(db.$client.options.connectionString as string);
  let isLosing = true;
  const links = new Set<Socket>();
  // PgBouncer in transaction mode: everything works, but the notices do not come through.
  const pooler = createServer((client) => {
    const server = connect(Number(port), hostname);
    let rest = Buffer.alloc(0);
    server.on('data', (data) => {
      rest = Buffer.concat([rest, data]);
      // Every message has its type, and its length without the type.
      while (rest.length >= 5 && rest.length > rest.readInt32BE(1)) {
        const end = rest.readInt32BE(1) + 1;
        const isNotice = rest[0] === 'A'.charCodeAt(0);
        if (!isNotice || !isLosing) client.write(rest.subarray(0, end));
        rest = rest.subarray(end);
      }
    });
    client.on('data', (data) => server.write(data));
    for (const [one, other] of [
      [client, server],
      [server, client],
    ] as const) {
      links.add(one);
      one.on('error', () => {}).on('close', () => other.destroy());
    }
  });
  await new Promise<void>((resolve) => pooler.listen(0, '127.0.0.1', resolve));
  const through = new URL(db.$client.options.connectionString as string);
  through.host = `127.0.0.1:${(pooler.address() as AddressInfo).port}`;
  const behind = createDatabase(through.toString());
  const errors: unknown[] = [];
  const heard: Notice[] = [];
  let starts = 0;
  const { close } = subscribe(
    behind,
    {
      onNotice: (one) => heard.push(one),
      onStart: () => {
        starts += 1;
      },
      onError: (error) => errors.push(error),
    },
    { probeMs: 100, probeLimitMs: 1_000 },
  );
  try {
    await expect.poll(() => errors.length).toBeGreaterThan(0);
    expect(String(errors[0])).toMatch(/DATABASE_URL.*directly to PostgreSQL/);
    expect(starts).toBe(0);
    isLosing = false;
    await expect.poll(() => starts).toBeGreaterThan(0);
    // It is also noticed later, whatever the probes of others say.
    const probe = JSON.stringify({ type: 'probe', id: 'other', count: 1_000_000 });
    await db.$client.query("select pg_notify('roomtree_chat', $1)", [probe]);
    await publish(db, notice(1));
    await expect.poll(() => heard).toEqual([notice(1)]);
    const count = errors.length;
    isLosing = true;
    await expect.poll(() => errors.length).toBeGreaterThan(count);
  } finally {
    await close();
    for (const link of links) link.destroy();
    pooler.close();
    await behind.$client.end().catch(() => {});
  }
});

test('nobody hears the probes of others', async () => {
  const [one, two] = [await replica({ probeMs: 50 }), await replica({ probeMs: 50 })];
  const all: string[] = [];
  const raw = await db.$client.connect();
  try {
    raw.on('notification', ({ payload = '' }) => all.push(payload));
    await raw.query('listen roomtree_chat');
    await expect.poll(() => new Set(all).size).toBeGreaterThan(1);
  } finally {
    raw.release(true);
  }
  expect([one.heard, two.heard]).toEqual([[], []]);
  expect([one.starts(), two.starts()]).toEqual([1, 1]);
});
