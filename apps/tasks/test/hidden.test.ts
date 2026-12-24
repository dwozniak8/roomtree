import { randomUUID } from 'node:crypto';
import { recordQueries } from '@roomtree/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

/** Tim has a task in a private room, where Ada is not a member. */
async function secret() {
  const space = await tasks.space({ ada: 'member', bob: 'admin', tim: 'member' });
  const bob = space.as('bob');
  const body = { name: 'Private', isPrivate: true };
  const room = (await bob('POST', `/v1/rooms/${space.id}/children`, body)).body.id as string;
  await tasks.server('PUT', `/v1/rooms/${room}/members/tim`, { role: 'member' });
  const { id } = (
    await bob('POST', `/v1/rooms/${room}/tasks`, {
      ...{ title: 'secret', assigneeId: 'tim' },
      attachments: [{ type: 'chat.message', id: 'hidden' }],
    })
  ).body;
  return { ada: space.as('ada'), room, id: id as string };
}

/**
 * What the databases do for a request. The time of an answer must not say that something is hidden,
 * so all of this has to be the same as when nothing is there.
 */
const work = async (request: () => Promise<{ body: unknown }>) =>
  recordQueries({ core: tasks.core, tasks: tasks.db }, request);

test.each([
  ['a thing', 'attachment=chat.message:hidden', 'attachment=chat.message:nothing'],
  ['a person', 'assigneeId=tim', 'assigneeId=nobody'],
  [
    'a time',
    'cursor=ffffffff-ffff-7fff-bfff-ffffffffffff',
    'cursor=00000000-0000-7000-8000-000000000000',
  ],
])('looking for %s asks for the same rooms, hidden task or not', async (_, there, nothing) => {
  const { ada, room } = await secret();
  const list = (query: string) => work(() => ada('GET', `/v1/tasks?${query}`));
  const [found, missing] = [await list(there), await list(nothing)];
  const shape = (queries: typeof found) =>
    queries.map(({ database, text, rows }) => ({ database, text, rows }));
  expect(shape(found)).toEqual(shape(missing));
  // Core says first which rooms are in question, and nothing is looked for in others.
  const first = found.findIndex(({ database }) => database === 'tasks');
  expect(found.slice(first).map(({ database }) => database)).toEqual(['tasks']);
  expect(first).toBeGreaterThan(0);
  expect(JSON.stringify(found)).not.toContain(room);
});

test.each([
  ['by ID in a list', (id: string) => `/v1/tasks?ids=${id}`],
  ['alone', (id: string) => `/v1/tasks/${id}`],
])('a hidden task %s takes the same queries as a missing one', async (_, url) => {
  const { ada, id } = await secret();
  const load = (one: string) => work(() => ada('GET', url(one)));
  const [hidden, missing] = [await load(id), await load(randomUUID())];
  expect(hidden.map(({ text }) => text)).toEqual(missing.map(({ text }) => text));
  // Core finds a room in both cases, so it also takes the same time.
  expect(hidden.at(-1)).toMatchObject({ database: 'core', rows: 1 });
  expect(missing.at(-1)).toMatchObject({ database: 'core', rows: 1 });
  // Its content is not even read.
  expect(JSON.stringify(hidden)).not.toContain('title');
});

test('no other task is read, however many there are', async () => {
  const { ada, room } = await secret();
  await tasks.db.$client.query(
    `insert into tasks (id, room_id, title, assignee_id, state, done_at)
     select gen_random_uuid(), $1, 'secret', 'tim', x.state, case x.state when 'done' then now() end
     from (select i, (array['todo', 'done'])[1 + i % 2]::task_state as state
       from generate_series(1, 20000) i) x`,
    [room],
  );
  await tasks.db.$client.query(
    `insert into attachments (task_id, room_id, type, id)
     select id, room_id, 'chat.message', 'hidden' from tasks where room_id = $1
     on conflict do nothing`,
    [room],
  );
  await tasks.db.$client.query('analyze');
  const things = Array.from({ length: 99 }, (_, n) => `attachment=chat.message:${n}`).join('&');
  const filters = ['', 'assigneeId=tim', `attachment=chat.message:hidden&${things}`];
  for (const filter of filters.flatMap((one) => [one, `${one}&state=todo`, `${one}&state=done`])) {
    const queries = await work(() => ada('GET', `/v1/tasks?${filter}`));
    const { text, values } = queries.at(-1) as (typeof queries)[number];
    const { rows } = await tasks.db.$client.query(`explain (analyze, format json) ${text}`, values);
    const [plan] = rows[0]['QUERY PLAN'];
    const read = [...JSON.stringify(plan).matchAll(/"(?:Actual Rows|Rows Removed[^"]*)":(\d+)/g)];
    expect(read.length).toBeGreaterThan(3);
    expect(Math.max(...read.map(([, count]) => Number(count))), filter).toBeLessThanOrEqual(100);
  }
});
