import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

/** In groups of 30: a slow computer refuses some when many more come at once. */
async function times<T>(count: number, run: (n: number) => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  while (results.length < count) {
    const [start, length] = [results.length, Math.min(30, count - results.length)];
    results.push(...(await Promise.all(Array.from({ length }, (_, n) => run(start + n)))));
  }
  return results;
}

test('the same clientId many times at once creates one task', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const body = { title: 'x', clientId: 'c', attachments: [{ type: 'a.b', id: '1' }] };
  const answers = await times(40, () => ada('POST', `/v1/rooms/${room}/tasks`, body));
  expect(answers.map(({ status }) => status).sort()).toEqual([...Array(39).fill(200), 201]);
  expect(new Set(answers.map((answer) => JSON.stringify(answer.body))).size).toBe(1);
  expect((await ada('GET', `/v1/rooms/${room}/tasks`)).body.items).toHaveLength(1);
});

test('the limit of 100 holds when many attach at once', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const { id } = (await as('ada')('POST', `/v1/rooms/${room}/tasks`, { title: 'x' })).body;
  const answers = await times(130, (n) =>
    as(n % 2 ? 'ada' : 'ben')('POST', `/v1/tasks/${id}/attachments`, { type: 'a.b', id: `${n}` }),
  );
  const codes = answers.map(({ status }) => status).sort();
  expect(codes).toEqual([...Array(100).fill(201), ...Array(30).fill(422)]);
  expect((await as('ada')('GET', `/v1/tasks/${id}`)).body.attachments).toHaveLength(100);
});

test('attaching and detaching at once loses nothing', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const attachments = Array.from({ length: 30 }, (_, n) => ({ type: 'a.b', id: `old ${n}` }));
  const body = { title: 'x', attachments };
  const { id } = (await ada('POST', `/v1/rooms/${room}/tasks`, body)).body;
  const url = `/v1/tasks/${id}/attachments`;
  const answers = await times(90, async (n) => {
    if (n % 3 === 0) return ada('DELETE', `${url}/a.b/old%20${n / 3}`);
    // Two people attach the same thing.
    if (n % 3 === 1) return ada('POST', url, { type: 'a.b', id: `new ${n}` });
    return ben('POST', url, { type: 'a.b', id: `new ${n - 1}` });
  });
  expect(answers.filter(({ status }) => status >= 300)).toEqual([]);
  const { body: task } = await ada('GET', `/v1/tasks/${id}`);
  const found = task.attachments.map((one: { id: string }) => one.id).sort();
  expect(found).toEqual(Array.from({ length: 30 }, (_, n) => `new ${n * 3 + 1}`).sort());
});

test('people who change different fields at once do not undo each other', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const { id } = (await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'x' })).body;
  for (let round = 0; round < 10; round += 1) {
    const changes = {
      title: `Title ${round}`,
      description: `Text ${round}`,
      metadata: { round },
      state: round % 2 ? 'todo' : 'done',
      assigneeId: round % 2 ? 'ada' : 'ben',
    };
    const answers = await Promise.all([
      ...Object.entries(changes).map(([key, value], n) =>
        (n % 2 ? ada : ben)('PATCH', `/v1/tasks/${id}`, { [key]: value }),
      ),
      ada('POST', `/v1/tasks/${id}/attachments`, { type: 'a.b', id: `${round}` }),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 200, 200, 201]);
    const { body } = await ada('GET', `/v1/tasks/${id}`);
    expect(body).toMatchObject(changes);
    expect(body.attachments).toHaveLength(round + 1);
    expect(body.doneAt === null).toBe(body.state === 'todo');
  }
});

test('many who finish a task at once agree on the first time', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const { id } = (await as('ada')('POST', `/v1/rooms/${room}/tasks`, { title: 'x' })).body;
  const answers = await times(20, (n) =>
    as(n % 2 ? 'ada' : 'ben')('PATCH', `/v1/tasks/${id}`, { state: 'done' }),
  );
  expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([200]));
  const seen = answers.map(({ body }) => `${body.doneAt} ${body.doneBy} ${body.updatedAt}`);
  expect(new Set(seen).size).toBe(1);
});

const inTransaction = async (
  run: (query: TestTasks['db']['$client']['query']) => Promise<void>,
) => {
  const client = await tasks.db.$client.connect();
  try {
    await client.query('begin');
    await run(client.query.bind(client) as never);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback');
    throw error;
  } finally {
    client.release();
  }
};

const untilWaiting = (count: number) =>
  expect
    .poll(async () => {
      const { rows } = await tasks.db.$client.query(
        `select 1 from pg_stat_activity
         where datname = current_database() and wait_event_type = 'Lock'`,
      );
      return rows.length;
    })
    .toBe(count);

test('a role that is lost while a change waits is lost for the change', async () => {
  const {
    id: space,
    room,
    as,
  } = await tasks.space({ ada: 'member', ben: 'member', max: 'admin', out: 'admin' });
  const attachments = [{ type: 'a.b', id: '1' }];
  const [ada, ben, max, out] = [as('ada'), as('ben'), as('max'), as('out')];
  const create = async (call: typeof ada) =>
    (await call('POST', `/v1/rooms/${room}/tasks`, { title: 'x', attachments })).body.id as string;
  const [id, own] = [await create(ada), await create(ben)];
  const url = `/v1/tasks/${id}`;
  const waiting = () => [
    ben('PATCH', url, { title: 'changed' }),
    ben('POST', `${url}/attachments`, { type: 'a.b', id: '2' }),
    ben('DELETE', `${url}/attachments/a.b/1`),
    ben('DELETE', `/v1/tasks/${own}`),
    // An admin who becomes a member cannot delete the task of someone else.
    max('DELETE', url),
    out('PATCH', url, { title: 'changed' }),
    out('DELETE', url),
  ];
  let answers: ReturnType<typeof waiting> = [];
  await inTransaction(async (query) => {
    await query('select 1 from tasks where id = any($1) for update', [[id, own]]);
    answers = waiting();
    // Each has passed its first check when it waits for the row.
    await untilWaiting(answers.length);
    await tasks.server('PUT', `/v1/rooms/${space}/members/ben`, { role: 'viewer' });
    await tasks.server('PUT', `/v1/rooms/${space}/members/max`, { role: 'member' });
    await tasks.server('PUT', '/v1/users/out', { name: 'out', disabled: true });
  });
  expect((await Promise.all(answers)).map(({ status, body }) => body?.code ?? status)).toEqual([
    ...Array(5).fill('insufficient_role'),
    ...Array(2).fill('task_not_found'),
  ]);
  const { body } = await ada('GET', url);
  expect(body).toMatchObject({ title: 'x', attachments: [{ id: '1' }] });
  expect((await ada('GET', `/v1/tasks/${own}`)).status).toBe(200);
});

test('a person who is disabled while a new task waits creates nothing', async () => {
  const { room, as } = await tasks.space({ ada: 'member', eve: 'member' });
  let creating: ReturnType<ReturnType<typeof as>> | undefined;
  await inTransaction(async (query) => {
    await query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`room ${room}`]);
    creating = as('eve')('POST', `/v1/rooms/${room}/tasks`, { title: 'late' });
    await untilWaiting(1);
    await tasks.server('PUT', '/v1/users/eve', { name: 'eve', disabled: true });
  });
  expect((await creating)?.body.code).toBe('room_not_found');
  expect((await as('ada')('GET', `/v1/rooms/${room}/tasks`)).body.items).toEqual([]);
});

test('a task that is deleted while its clientId is repeated is created again', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  // Deletes the first task between two statements of the request that repeats it.
  await tasks.db.$client.query(`
    create function delete_first() returns trigger language plpgsql as $$
      begin
        delete from tasks where title = 'first' and client_id = 'race';
        return null;
      end $$;
    create trigger delete_first after insert on tasks
      for each statement when (pg_trigger_depth() = 0) execute function delete_first()`);
  try {
    let repeating: ReturnType<ReturnType<typeof as>> | undefined;
    await inTransaction(async (query) => {
      await query('set local session_replication_role = replica');
      await query(
        `insert into tasks (id, room_id, title, author_id, client_id)
         values (gen_random_uuid(), $1, 'first', 'ada', 'race')`,
        [room],
      );
      const body = { title: 'second', clientId: 'race' };
      repeating = as('ada')('POST', `/v1/rooms/${room}/tasks`, body);
      await untilWaiting(1);
    });
    expect(await repeating).toMatchObject({ status: 201, body: { title: 'second' } });
  } finally {
    await tasks.db.$client.query('drop function delete_first cascade');
  }
  expect((await as('ada')('GET', `/v1/rooms/${room}/tasks`)).body.items).toHaveLength(1);
});
