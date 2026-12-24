import { afterAll, beforeAll, expect, test } from 'vitest';
import { handleCoreEvent } from '../src/cleanup.js';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

const rows = async (query: string, values: unknown[]) =>
  (await tasks.db.$client.query(query, values)).rows;

/** Waits until a transaction in the database of tasks waits for a lock. */
async function untilSomeoneWaits() {
  await expect
    .poll(
      async () =>
        (
          await rows(
            `select 1 from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'`,
            [],
          )
        ).length,
    )
    .toBeGreaterThan(0);
}

test('a deleted room takes its tasks with it, also in the rooms below', async () => {
  const { id: space, room, as } = await tasks.space({ ada: 'admin' });
  const ada = as('ada');
  const below = (await ada('POST', `/v1/rooms/${room}/children`, { name: 'Below' })).body.id;
  const other = (await ada('POST', `/v1/rooms/${space}/children`, { name: 'Other' })).body.id;
  const task = { title: 'x', attachments: [{ type: 'a.b', id: 'cleanup' }] };
  for (const one of [room, below, other]) await ada('POST', `/v1/rooms/${one}/tasks`, task);
  await ada('DELETE', `/v1/rooms/${room}`);
  await tasks.handleEvents();
  const left = await rows('select room_id from tasks where room_id = any($1)', [
    [room, below, other],
  ]);
  expect(left).toEqual([{ room_id: other }]);
  expect(await rows(`select 1 from attachments where id = 'cleanup'`, [])).toHaveLength(1);
  // The service handles an event again after a crash.
  const event = { type: 'room.deleted' as const, payload: { roomId: room, spaceId: space } };
  await handleCoreEvent({ id: 1n, ...event } as never, tasks.db);
});

test('a deleted person is not assigned any more, and their tasks stay', async () => {
  const { room, as } = await tasks.space({ ada: 'member', gone: 'member' });
  const [ada, gone] = [as('ada'), as('gone')];
  const url = `/v1/rooms/${room}/tasks`;
  const body = { title: 'theirs', assigneeId: 'gone' };
  const theirs = (await gone('POST', url, body)).body;
  await gone('PATCH', `/v1/tasks/${theirs.id}`, { state: 'done' });
  await ada('POST', url, { title: 'ada', assigneeId: 'ada' });
  await tasks.server('DELETE', '/v1/users/gone');
  await tasks.handleEvents();
  const { items } = (await ada('GET', url)).body;
  expect(items).toMatchObject([
    { title: 'ada', assigneeId: 'ada' },
    { title: 'theirs', assigneeId: null, authorId: 'gone', doneBy: 'gone', state: 'done' },
  ]);
});

test('a task that is being created when its room is deleted does not stay', async () => {
  const { room, as } = await tasks.space({ ada: 'admin' });
  const ada = as('ada');
  // Holds the requests between their checks and the end of their transactions.
  const blocker = await tasks.db.$client.connect();
  try {
    await blocker.query('begin');
    await blocker.query('lock table tasks in share row exclusive mode');
    const creating = ada('POST', `/v1/rooms/${room}/tasks`, { title: 'late' });
    await untilSomeoneWaits();
    await ada('DELETE', `/v1/rooms/${room}`);
    const cleaning = tasks.handleEvents();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await blocker.query('commit');
    await Promise.all([creating, cleaning]);
  } finally {
    blocker.release();
  }
  expect(await rows('select title from tasks where room_id = $1', [room])).toEqual([]);
});

test('a room that is deleted before the write is noticed after the wait', async () => {
  const { room, as } = await tasks.space({ ada: 'admin' });
  const ada = as('ada');
  // The cleanup of the room has the lock, and the request has already passed its first check.
  const blocker = await tasks.db.$client.connect();
  try {
    await blocker.query('begin');
    await blocker.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`room ${room}`]);
    const creating = ada('POST', `/v1/rooms/${room}/tasks`, { title: 'late' });
    await untilSomeoneWaits();
    await ada('DELETE', `/v1/rooms/${room}`);
    await blocker.query('commit');
    expect((await creating).body.code).toBe('room_not_found');
  } finally {
    blocker.release();
  }
  expect(await rows('select title from tasks where room_id = $1', [room])).toEqual([]);
});

test.each(['a new task', 'a change'])(
  '%s does not keep a person who is deleted meanwhile',
  async (kind) => {
    const { room, as } = await tasks.space({ ada: 'admin', late: 'member' });
    const ada = as('ada');
    const url = `/v1/rooms/${room}/tasks`;
    const { id } = (await ada('POST', url, { title: 'x' })).body;
    const blocker = await tasks.db.$client.connect();
    try {
      await blocker.query('begin');
      await blocker.query('lock table tasks in share row exclusive mode');
      const assigning =
        kind === 'a change'
          ? ada('PATCH', `/v1/tasks/${id}`, { assigneeId: 'late' })
          : ada('POST', url, { title: 'y', assigneeId: 'late' });
      await untilSomeoneWaits();
      await tasks.server('DELETE', '/v1/users/late');
      const cleaning = tasks.handleEvents();
      await new Promise((resolve) => setTimeout(resolve, 200));
      await blocker.query('commit');
      await Promise.all([assigning, cleaning]);
    } finally {
      blocker.release();
    }
    expect(await rows(`select 1 from tasks where assignee_id = 'late'`, [])).toEqual([]);
  },
);
