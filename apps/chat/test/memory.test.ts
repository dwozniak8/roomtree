import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

const MB = 1024 * 1024;
type Page = { items: { id: string; number: number }[]; nextCursor: string | null };

/** Messages near their limits. A control character takes six bytes in JSON. */
async function fill(room: string, count: number): Promise<string[]> {
  await chat.db.$client.query(
    `insert into room_state (room_id, last_number) values ($1, $2)
     on conflict (room_id) do update set last_number = $2`,
    [room, count],
  );
  const { rows } = await chat.db.$client.query(
    `insert into messages (id, room_id, number, change_number, text, metadata, attachments)
     select gen_random_uuid(), $1, i, i, repeat(chr(1), 10000),
       jsonb_build_object('a', repeat('m', 16000)),
       (select jsonb_agg(jsonb_build_object('type', 'a.b', 'id', j || repeat(chr(1), 250)))
        from generate_series(1, 20) j)
     from generate_series(1, $2::int) i returning id`,
    [room, count],
  );
  await chat.db.$client.query(
    `insert into mentions (message_id, user_id)
     select id, i || repeat(chr(1), 250) from messages, generate_series(1, 50) i
     where room_id = $1`,
    [room],
  );
  return rows.map(({ id }) => id);
}

test.each([
  ['the history', 'cursor', ''],
  ['the changes', 'changedAfter', '0'],
])('a page of %s is limited in its size, and nothing is left out', async (_, name, start) => {
  const { room, as } = await chat.space({ ada: 'member' });
  await fill(room, 25);
  const pages: Page[] = [];
  for (let at: string | null = start; at !== null; at = pages.at(-1)?.nextCursor ?? null) {
    const url = `/v1/rooms/${room}/messages?limit=200${at && `&${name}=${at}`}`;
    const page: Page & { lastNumber: number } = (await as('ada')('GET', url)).body;
    expect(JSON.stringify(page).length).toBeLessThan(MB);
    expect(page.items.length).toBeGreaterThan(1);
    expect(page.lastNumber).toBe(25);
    pages.push(page);
  }
  expect(pages.length).toBeGreaterThan(3);
  const numbers = pages.flatMap(({ items }) => items.map(({ number }) => number));
  const all = Array.from({ length: 25 }, (_one, i) => i + 1);
  expect(numbers).toEqual(name === 'cursor' ? all.reverse() : all);
});

test('messages by ID are complete, also when they are large', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const ids = await fill(room, 15);
  const { body } = await as('ada')('GET', `/v1/messages?ids=${ids.join(',')}`);
  expect(body.items.map(({ id }: { id: string }) => id)).toEqual(ids);
  expect(body.items[14].mentions).toHaveLength(50);
});

test('one person cannot have all lists at once', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const { id } = (await ada('POST', `/v1/rooms/${room}/messages`, { text: 'x' })).body;
  const blocker = await chat.db.$client.connect();
  const waiting = async () =>
    (
      await chat.db.$client.query(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      )
    ).rows.length;
  const statuses: number[] = [];
  let greedy: Promise<unknown>[] = [];
  try {
    await blocker.query('begin');
    await blocker.query('lock table messages');
    greedy = Array.from({ length: 60 }, async (_, i) => {
      const url = i % 2 ? `/v1/messages?ids=${id}` : `/v1/rooms/${room}/messages`;
      statuses.push((await ada('GET', url)).status);
    });
    // What is too much is refused, and the others wait without a connection to the database.
    await expect.poll(() => statuses, { timeout: 4_000 }).toEqual(Array(7).fill(503));
    await expect.poll(waiting).toBe(3);
    await sleep(200);
    expect(await waiting()).toBe(3);
    greedy.push(
      ben('GET', `/v1/rooms/${room}/messages`).then(({ status }) => expect(status).toBe(200)),
    );
    await expect.poll(waiting).toBe(4);
  } finally {
    await blocker.query('rollback');
    blocker.release();
  }
  await Promise.all(greedy);
  expect(statuses.filter((status) => status === 200)).toHaveLength(53);
});

test('one person loads only one large answer by ID at once', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const ids = await fill(room, 15);
  const pool = chat.db.$client;
  const query = pool.query as (...parameters: unknown[]) => Promise<unknown>;
  let [running, most, total] = [0, 0, 0];
  const spy = vi.spyOn(pool, 'query').mockImplementation((async (
    ...parameters: [{ text: string }, unknown]
  ) => {
    // The rest of the messages, after those that fit into a page.
    const isRest = / in \(/.test(parameters[0].text) && !/recursive/.test(parameters[0].text);
    if (!isRest || !/"metadata"/.test(parameters[0].text)) return query.apply(pool, parameters);
    running += 1;
    total += 1;
    most = Math.max(most, running);
    await sleep(100);
    running -= 1;
    return query.apply(pool, parameters);
  }) as never);
  try {
    const url = `/v1/messages?ids=${ids.join(',')}`;
    const answers = await Promise.all([1, 2, 3].map(() => as('ada')('GET', url)));
    expect(answers.map(({ body }) => body.items.length)).toEqual(Array(3).fill(ids.length));
  } finally {
    spy.mockRestore();
  }
  expect({ most, total }).toEqual({ most: 1, total: 3 });
});
