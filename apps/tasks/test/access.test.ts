import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

type Call = Awaited<ReturnType<TestTasks['space']>>['as'] extends (sub: string) => infer C
  ? C
  : never;

const THING = { type: 'chat.message', id: 'm1' };

/** Every request of the API that is about one room, on a task that Ada wrote. */
async function requests(room: string, author: Call) {
  const create = async () =>
    (await author('POST', `/v1/rooms/${room}/tasks`, { title: 'x', attachments: [THING] })).body.id;
  const [id, removed] = [await create(), await create()];
  const url = `/v1/tasks/${id}`;
  return {
    list: (call: Call) => call('GET', `/v1/rooms/${room}/tasks`),
    read: (call: Call) => call('GET', url),
    create: (call: Call) => call('POST', `/v1/rooms/${room}/tasks`, { title: 'new' }),
    change: (call: Call) => call('PATCH', url, { title: 'changed' }),
    attach: (call: Call) => call('POST', `${url}/attachments`, { type: 'a.b', id: '1' }),
    detach: (call: Call) => call('DELETE', `${url}/attachments/chat.message/m1`),
    delete: (call: Call) => call('DELETE', `/v1/tasks/${removed}`),
  };
}

async function results(room: string, author: Call, call: Call) {
  const entries = Object.entries(await requests(room, author));
  const answers = [];
  for (const [name, send] of entries) {
    const { status, body } = await send(call);
    answers.push([name, body?.code ?? status]);
  }
  return Object.fromEntries(answers);
}

const all = (value: unknown) => ({
  ...{ list: value, read: value, create: value, change: value },
  ...{ attach: value, detach: value, delete: value },
});
const hidden = { ...all('task_not_found'), list: 'room_not_found', create: 'room_not_found' };
const allowed = {
  ...{ list: 200, read: 200, create: 201, change: 200 },
  ...{ attach: 201, detach: 204, delete: 204 },
};

test('each role can do what the design says', async () => {
  const { room, as } = await tasks.space({
    ...{ ada: 'member', vic: 'viewer', mia: 'member', max: 'admin' },
  });
  const [ada] = [as('ada')];
  const viewer = { ...all('insufficient_role'), list: 200, read: 200 };
  expect(await results(room, ada, as('vic'))).toEqual(viewer);
  // Everyone can finish or change a task, but only its author and admins delete it.
  expect(await results(room, ada, as('mia'))).toEqual({ ...allowed, delete: 'insufficient_role' });
  expect(await results(room, ada, as('max'))).toEqual(allowed);
  expect(await results(room, ada, ada)).toEqual(allowed);
  expect(await results(room, ada, tasks.server)).toEqual(allowed);
});

test('an author who only reads now cannot delete', async () => {
  const { id: space, room, as } = await tasks.space({ ada: 'member' });
  const { id } = (await as('ada')('POST', `/v1/rooms/${room}/tasks`, { title: 'x' })).body;
  await tasks.server('PUT', `/v1/rooms/${space}/members/ada`, { role: 'viewer' });
  const refused = await as('ada')('DELETE', `/v1/tasks/${id}`);
  expect([refused.status, refused.body.code]).toEqual([403, 'insufficient_role']);
});

test('a task that is hidden looks like one that does not exist', async () => {
  const {
    id: space,
    room,
    as,
  } = await tasks.space({ ada: 'admin', ben: 'member', cleo: 'member' });
  const other = await tasks.space({ dan: 'admin', ada: 'admin' });
  const [ada, ben] = [as('ada'), as('ben')];
  const secret = { name: 'Closed', isPrivate: true };
  const closed = (await ada('POST', `/v1/rooms/${space}/children`, secret)).body.id;
  await tasks.server('DELETE', `/v1/rooms/${space}/members/cleo`);

  expect(await results(closed, ada, ben)).toEqual(hidden);
  expect(await results(room, ada, as('cleo'))).toEqual(hidden);
  expect(await results(room, ada, other.as('dan'))).toEqual(hidden);
  // The same person, but with a token of another space.
  expect(await results(room, ada, other.as('ada'))).toEqual(hidden);

  const { id } = (await ada('POST', `/v1/rooms/${closed}/tasks`, { title: 'x' })).body;
  const missing = '019b0000-0000-7000-8000-000000000000';
  const texts = [];
  for (const one of [id, missing, 'no-uuid', '%00']) {
    const { status, body } = await ben('GET', `/v1/tasks/${one}`);
    texts.push(JSON.stringify([status, { ...body, requestId: '' }]));
  }
  expect(new Set(texts).size).toBe(1);
  // A wrong assignee or a full task is not mentioned either.
  const change = await ben('PATCH', `/v1/tasks/${id}`, { assigneeId: 'nobody' });
  expect(change.body.code).toBe('task_not_found');
});

test('a room that opens or closes takes its tasks with it', async () => {
  const { room, as } = await tasks.space({ ada: 'admin', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const task = { title: 'x', assigneeId: 'ben', attachments: [{ type: 'a.b', id: 'moves' }] };
  const { id } = (await ada('POST', `/v1/rooms/${room}/tasks`, task)).body;
  const seen = async () => {
    const lists = ['assigneeId=me', `ids=${id}`, 'attachment=a.b:moves', 'state=todo'];
    const counts = [];
    for (const query of lists)
      counts.push((await ben('GET', `/v1/tasks?${query}`)).body.items.length);
    return [...counts, (await ben('GET', `/v1/tasks/${id}`)).status];
  };
  expect(await seen()).toEqual([1, 1, 1, 1, 200]);
  await ada('PATCH', `/v1/rooms/${room}`, { isPrivate: true });
  expect(await seen()).toEqual([0, 0, 0, 0, 404]);
  // The person stays assigned, which the others can see.
  expect((await ada('GET', `/v1/tasks/${id}`)).body.assigneeId).toBe('ben');
  await ada('PUT', `/v1/rooms/${room}/members/ben`, { role: 'viewer' });
  expect(await seen()).toEqual([1, 1, 1, 1, 200]);
  await ada('DELETE', `/v1/rooms/${room}/members/ben`);
  await ada('PATCH', `/v1/rooms/${room}`, { isPrivate: false });
  expect(await seen()).toEqual([1, 1, 1, 1, 200]);
});

test('every route needs credentials', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const none: Call = async (method, url, body) => {
    const response = await fetch(tasks.baseUrl + url, {
      method,
      ...(body && {
        body: JSON.stringify(body),
        headers: { 'content-type': 'application/json' },
      }),
    });
    return { status: response.status, body: await response.json() };
  };
  expect(await results(room, as('ada'), none)).toEqual(all('credentials_required'));
  expect((await none('GET', '/v1/tasks')).body.code).toBe('credentials_required');
});
