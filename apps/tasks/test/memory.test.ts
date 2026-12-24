import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

const MB = 1024 * 1024;
type Body = { items: { id: string; attachments: unknown[] }[]; nextCursor: string | null };

/** Tasks near their limits. A control character takes six bytes in JSON. */
async function fill(room: string, count: number): Promise<string[]> {
  const { rows } = await tasks.db.$client.query(
    `insert into tasks (id, room_id, title, description, metadata, state, done_at)
     select gen_random_uuid(), $1, 'heavy', repeat(chr(1), 10000),
       jsonb_build_object('a', repeat('m', 16000)), 'done', now() - i * interval '1 minute'
     from generate_series(1, $2::int) i returning id`,
    [room, count],
  );
  await tasks.db.$client.query(
    `insert into attachments (task_id, room_id, type, id)
     select id, room_id, 'a.b', i || repeat(chr(1), 250)
     from tasks, generate_series(1, 100) i where room_id = $1`,
    [room],
  );
  return rows.map(({ id }) => id);
}

test('a page is limited in its size, and nothing is left out', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const ids = await fill(room, 20);
  await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'small' });
  for (const list of [`/v1/rooms/${room}/tasks?`, '/v1/tasks?', '/v1/tasks?state=done&']) {
    const pages: Body[] = [];
    for (
      let cursor: string | null = '';
      cursor !== null;
      cursor = pages.at(-1)?.nextCursor ?? null
    ) {
      const page: Body = (await ada('GET', `${list}limit=200${cursor && `&cursor=${cursor}`}`))
        .body;
      expect(JSON.stringify(page).length).toBeLessThan(MB);
      expect(page.items.length).toBeGreaterThan(1);
      pages.push(page);
    }
    expect(pages.length).toBeGreaterThan(3);
    const found = pages.flatMap(({ items }) => items.map(({ id }) => id));
    expect(new Set(found).size).toBe(found.length);
    expect(found).toEqual(expect.arrayContaining(ids));
  }
});

test('a page of ordinary tasks has as many as were asked for', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  await tasks.db.$client.query(
    `insert into tasks (id, room_id, title, description)
     select gen_random_uuid(), $1, 'x', repeat('d', 500) from generate_series(1, 201)`,
    [room],
  );
  const { body } = await as('ada')('GET', `/v1/rooms/${room}/tasks?limit=200`);
  expect(body.items).toHaveLength(200);
  expect(body.nextCursor).toBe(body.items.at(-1).id);
  const url = `/v1/rooms/${room}/tasks?limit=200&cursor=${body.nextCursor}`;
  expect((await as('ada')('GET', url)).body).toMatchObject({ items: [{}], nextCursor: null });
});

test('tasks by ID are complete, also when they are large', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ids = await fill(room, 12);
  const asked = [...ids.slice(0, 6), randomUUID(), ...ids.slice(6)];
  const { body } = await as('ada')('GET', `/v1/tasks?ids=${asked.join(',')}`);
  expect(body.items.map(({ id }: { id: string }) => id)).toEqual(ids);
  expect(body.items[11].attachments).toHaveLength(100);
  expect(body.nextCursor).toBeNull();
});

test('one person cannot have all lists at once', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'x' });
  const blocker = await tasks.db.$client.connect();
  const urls = ['/v1/tasks', `/v1/rooms/${room}/tasks`, `/v1/tasks?ids=${randomUUID()}`];
  const waiting = async () =>
    (
      await tasks.db.$client.query(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      )
    ).rows.length;
  const statuses: number[] = [];
  let greedy: Promise<unknown>[] = [];
  try {
    await blocker.query('begin');
    await blocker.query('lock table tasks');
    greedy = Array.from({ length: 60 }, async (_, i) => {
      statuses.push((await ada('GET', urls[i % 3] as string)).status);
    });
    // What is too much is refused, and the others wait without a connection to the database.
    await expect.poll(() => statuses, { timeout: 4_000 }).toEqual(Array(7).fill(503));
    await expect.poll(waiting).toBe(3);
    await sleep(200);
    expect(await waiting()).toBe(3);
    greedy.push(ben('GET', '/v1/tasks').then(({ status }) => expect(status).toBe(200)));
    await expect.poll(waiting).toBe(4);
  } finally {
    await blocker.query('rollback');
    blocker.release();
  }
  await Promise.all(greedy);
  expect(statuses.filter((status) => status === 200)).toHaveLength(53);
});

test('one person loads only one large answer by ID at once', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ids = await fill(room, 12);
  const pool = tasks.db.$client;
  const query = pool.query as (...parameters: unknown[]) => Promise<unknown>;
  let [running, most, total] = [0, 0, 0];
  const spy = vi.spyOn(pool, 'query').mockImplementation((async (
    ...parameters: [{ text: string }, unknown]
  ) => {
    // The rest of the tasks, after those that fit into a page.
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
    const url = `/v1/tasks?ids=${ids.join(',')}`;
    const answers = await Promise.all([1, 2, 3].map(() => as('ada')('GET', url)));
    expect(answers.map(({ body }) => body.items.length)).toEqual(Array(3).fill(ids.length));
  } finally {
    spy.mockRestore();
  }
  expect({ most, total }).toEqual({ most: 1, total: 3 });
});
