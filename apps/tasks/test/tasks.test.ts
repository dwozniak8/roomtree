import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

test('a member creates a task with everything in it', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const attachments = [
    { type: 'mail.message', id: 'Zażółć/ab:C?' },
    { type: 'chat.message', id: '019B0000-0000-7000-8000-00000000000A' },
  ];
  const { status, body } = await ada('POST', `/v1/rooms/${room}/tasks`, {
    title: 'Send the invoice',
    description: 'To *Acme*, by <b>Friday</b>',
    assigneeId: 'ben',
    metadata: { due: '2027-01-08' },
    clientId: 'c1',
    attachments,
  });
  expect(status).toBe(201);
  expect(body).toEqual({
    id: expect.stringMatching(/^[\da-f-]{36}$/),
    roomId: room,
    title: 'Send the invoice',
    description: 'To *Acme*, by <b>Friday</b>',
    metadata: { due: '2027-01-08' },
    state: 'todo',
    assigneeId: 'ben',
    authorId: 'ada',
    clientId: 'c1',
    // In the order given. The case of a UUID means nothing.
    attachments: attachments.map(({ type, id }) => ({
      type,
      id: type === 'chat.message' ? id.toLowerCase() : id,
      addedBy: 'ada',
      addedAt: expect.stringMatching(/^\d{4}-.*Z$/),
    })),
    createdAt: expect.stringMatching(/^\d{4}-.*Z$/),
    updatedAt: expect.stringMatching(/^\d{4}-.*Z$/),
    doneAt: null,
    doneBy: null,
  });
  expect((await ben('GET', `/v1/tasks/${body.id}`)).body).toEqual(body);
  expect((await ben('GET', `/v1/rooms/${room}/tasks`)).body).toEqual({
    items: [body],
    nextCursor: null,
  });
});

test('a title is enough, and the server key is no person', async () => {
  const { room } = await tasks.space({});
  const { body } = await tasks.server('POST', `/v1/rooms/${room}/tasks`, { title: 'x' });
  expect(body).toMatchObject({ description: null, assigneeId: null, authorId: null });
  expect(body).toMatchObject({ metadata: {}, attachments: [], clientId: null, state: 'todo' });
  const attached = { type: 'acme.order', id: '7' };
  await tasks.server('POST', `/v1/tasks/${body.id}/attachments`, attached);
  const done = await tasks.server('PATCH', `/v1/tasks/${body.id}`, { state: 'done' });
  expect(done.body).toMatchObject({ doneAt: expect.any(String), doneBy: null });
  expect(done.body.attachments).toMatchObject([{ ...attached, addedBy: null }]);
});

test.each([
  {},
  { title: '' },
  { title: 'x'.repeat(501) },
  { title: 'x', description: 'x'.repeat(10_001) },
  { title: 'x', metadata: [] },
  { title: 'x', metadata: null },
  { title: 'x', clientId: '' },
  { title: 'x', clientId: 'x'.repeat(101) },
  { title: 'x', assigneeId: '' },
  { title: 'x', state: 'done' },
  { title: 'x', authorId: 'ada' },
  { title: 'x', attachments: [{ type: 'file', id: '1' }] },
  {
    title: 'x',
    attachments: [
      { type: 'a.b', id: '1' },
      { type: 'a.b', id: '1' },
    ],
  },
  // An address loses `.` and `..`, so nobody could detach them.
  { title: 'x', attachments: [{ type: 'a.b', id: '.' }] },
  { title: 'x', attachments: [{ type: 'a.b', id: '..' }] },
  // PostgreSQL would store both as the same text.
  {
    title: 'x',
    attachments: [
      { type: 'a.b', id: 'a\ud800' },
      { type: 'a.b', id: 'a\ufffd' },
    ],
  },
])('a wrong task %# is refused', async (body) => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const response = await as('ada')('POST', `/v1/rooms/${room}/tasks`, body);
  expect([response.status, response.body.code]).toEqual([400, 'validation_failed']);
});

test('the longest texts fit, and metadata has the limit of rooms', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const longest = {
    title: 'ż'.repeat(500),
    description: 'ż'.repeat(10_000),
    metadata: { x: 'x'.repeat(16 * 1024 - 8) },
  };
  const { status, body } = await ada('POST', `/v1/rooms/${room}/tasks`, longest);
  expect(status).toBe(201);
  expect(body).toMatchObject(longest);
  const metadata = { x: 'x'.repeat(16 * 1024 - 7) };
  for (const refused of [
    await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'x', metadata }),
    await ada('PATCH', `/v1/tasks/${body.id}`, { metadata }),
  ]) {
    expect([refused.status, refused.body.code]).toEqual([422, 'metadata_too_large']);
  }
});

test('a change touches only the fields that it contains', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const created = await ada('POST', `/v1/rooms/${room}/tasks`, {
    title: 'Old',
    description: 'Text',
    assigneeId: 'ada',
    metadata: { a: 1, b: 2 },
  });
  const url = `/v1/tasks/${created.body.id}`;
  let expected = created.body;
  for (const change of [
    { title: 'New' },
    { description: 'Other' },
    { metadata: { b: 3 } },
    { assigneeId: 'ben' },
    { description: null, assigneeId: null },
    { metadata: {} },
  ]) {
    const { status, body } = await ben('PATCH', url, change);
    expect(status).toBe(200);
    expected = { ...expected, ...change, updatedAt: body.updatedAt };
    expect(body).toEqual(expected);
    expect(body.updatedAt > created.body.createdAt).toBe(true);
  }
  for (const wrong of [{}, { roomId: room }, { title: null }, { state: 'open' }, { doneBy: 'x' }]) {
    expect((await ada('PATCH', url, wrong)).body.code).toBe('validation_failed');
  }
  expect((await ada('GET', url)).body).toEqual(expected);
});

test('repeating a change changes nothing, and done keeps its first time', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const body = { title: 'x', metadata: { a: [1, { b: null }], c: 2 } };
  const { id } = (await ada('POST', `/v1/rooms/${room}/tasks`, body)).body;
  const url = `/v1/tasks/${id}`;
  const done = (await ben('PATCH', url, { state: 'done' })).body;
  expect(done).toMatchObject({ state: 'done', doneBy: 'ben', doneAt: expect.any(String) });
  expect(Math.abs(Date.parse(done.doneAt) - Date.parse(done.updatedAt))).toBeLessThan(1_000);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect((await ada('PATCH', url, { state: 'done' })).body).toEqual(done);
  const same = { title: 'x', metadata: { c: 2, a: [1, { b: null }] }, state: 'done' };
  expect((await ada('PATCH', url, same)).body).toEqual(done);

  const open = (await ada('PATCH', url, { state: 'todo' })).body;
  expect(open).toMatchObject({ state: 'todo', doneAt: null, doneBy: null });
  const again = (await ada('PATCH', url, { state: 'done' })).body;
  expect(again.doneBy).toBe('ada');
  expect(again.doneAt > done.doneAt).toBe(true);
});

test('only someone who can work in the room is assigned', async () => {
  const { id, room, as } = await tasks.space({ ada: 'member', vic: 'viewer', zoe: 'member' });
  await tasks.space({ stranger: 'member' });
  await tasks.server('PUT', '/v1/users/zoe', { name: 'zoe', disabled: true });
  const ada = as('ada');
  const { body } = await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'x' });
  const answers = [];
  for (const assigneeId of ['vic', 'stranger', 'nobody', 'zoe', 'me']) {
    const responses = [
      await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'x', assigneeId }),
      await ada('PATCH', `/v1/tasks/${body.id}`, { assigneeId }),
      await tasks.server('PATCH', `/v1/tasks/${body.id}`, { assigneeId }),
    ];
    for (const { status, body } of responses) answers.push({ status, ...body, requestId: '' });
  }
  // Every answer is the same, so it does not say who exists.
  expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  expect(answers[0]).toMatchObject({ status: 422, code: 'invalid_assignee' });
  expect((await ada('GET', `/v1/rooms/${room}/tasks`)).body.items).toEqual([body]);

  // A person who loses access stays, also when a form sends all its fields again.
  await tasks.server('PUT', `/v1/rooms/${id}/members/vic`, { role: 'member' });
  const task = `/v1/tasks/${body.id}`;
  expect((await ada('PATCH', task, { assigneeId: 'vic' })).body.assigneeId).toBe('vic');
  await tasks.server('DELETE', `/v1/rooms/${id}/members/vic`);
  const form = await ada('PATCH', task, { title: 'y', assigneeId: 'vic' });
  expect(form.body).toMatchObject({ title: 'y', assigneeId: 'vic' });
  await ada('PATCH', task, { assigneeId: null });
  expect((await ada('PATCH', task, { assigneeId: 'vic' })).body.code).toBe('invalid_assignee');
});

test('the same clientId returns the first task', async () => {
  const { id: space, room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const url = `/v1/rooms/${room}/tasks`;
  const first = await ada('POST', url, { title: 'First', clientId: 'c', assigneeId: 'ben' });
  await tasks.server('DELETE', `/v1/rooms/${space}/members/ben`);
  // Also when what the first request needed is not there any more.
  const again = await ada('POST', url, { title: 'Again', clientId: 'c', assigneeId: 'ben' });
  expect([again.status, again.body]).toEqual([200, first.body]);
  await tasks.server('PUT', `/v1/rooms/${space}/members/ben`, { role: 'member' });

  const other = (await ada('POST', `/v1/rooms/${space}/children`, { name: 'Other' })).body.id;
  const task = { title: 'x', clientId: 'c' };
  expect((await ben('POST', url, task)).status).toBe(201);
  expect((await tasks.server('POST', url, task)).status).toBe(201);
  expect((await tasks.server('POST', url, task)).status).toBe(200);
  expect((await ada('POST', `/v1/rooms/${other}/tasks`, task)).status).toBe(201);
  expect((await ada('POST', url, { title: 'x' })).status).toBe(201);
  expect((await ada('POST', url, { title: 'x' })).status).toBe(201);
});

test('things are attached and detached one at a time', async () => {
  const { room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const { body } = await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'x' });
  const url = `/v1/tasks/${body.id}/attachments`;
  const thing = { type: 'chat.message', id: '019B0000-0000-7000-8000-00000000000A' };
  const added = await ben('POST', url, thing);
  expect(added.status).toBe(201);
  expect(added.body.attachments).toMatchObject([{ type: 'chat.message', addedBy: 'ben' }]);
  expect(added.body.updatedAt > body.updatedAt).toBe(true);
  for (const id of [thing.id, thing.id.toLowerCase()]) {
    const again = await ada('POST', url, { ...thing, id });
    expect([again.status, again.body]).toEqual([200, added.body]);
  }
  // Any text that another service or application uses as an ID.
  const odd = { type: 'acme-2.order', id: 'A/b:c?d=%20&ż ü#' };
  expect((await ada('POST', url, odd)).body.attachments).toHaveLength(2);
  const longest = { type: `a.${'x'.repeat(98)}`, id: 'ż'.repeat(255) };
  expect((await ada('POST', url, longest)).status).toBe(201);
  for (const { type, id } of [odd, longest, thing, thing]) {
    const removed = await ada('DELETE', `${url}/${type}/${encodeURIComponent(id)}`);
    expect([removed.status, removed.body]).toEqual([204, undefined]);
  }
  expect((await ada('GET', `/v1/tasks/${body.id}`)).body.attachments).toEqual([]);
  for (const wrong of [{}, { type: 'x', id: '1' }, { ...thing, name: 'x' }, { type: 'a.b' }]) {
    expect((await ada('POST', url, wrong)).body.code).toBe('validation_failed');
  }
});

test('a task has at most 100 attachments', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const list = (count: number) =>
    Array.from({ length: count }, (_, id) => ({ type: 'acme.order', id: `${id}` }));
  const url = `/v1/rooms/${room}/tasks`;
  const tooMany = await ada('POST', url, { title: 'x', attachments: list(101) });
  expect(tooMany).toMatchObject({ status: 422, body: { code: 'too_many_attachments' } });
  const { status, body } = await ada('POST', url, { title: 'x', attachments: list(100) });
  expect([status, body.attachments.length]).toEqual([201, 100]);
  const one = { type: 'acme.order', id: '100' };
  const refused = await ada('POST', `/v1/tasks/${body.id}/attachments`, one);
  expect(refused.body).toMatchObject({
    code: 'too_many_attachments',
    errors: [{ field: 'attachments', message: expect.stringContaining('100') }],
  });
  // What is there already is not one more.
  expect((await ada('POST', `/v1/tasks/${body.id}/attachments`, { ...one, id: '5' })).status).toBe(
    200,
  );
  await ada('DELETE', `/v1/tasks/${body.id}/attachments/acme.order/5`);
  expect((await ada('POST', `/v1/tasks/${body.id}/attachments`, one)).status).toBe(201);
});

test('a deleted task is gone', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const attachments = [{ type: 'a.b', id: 'gone' }];
  const { body } = await ada('POST', `/v1/rooms/${room}/tasks`, { title: 'x', attachments });
  const url = `/v1/tasks/${body.id}`;
  expect((await ada('DELETE', url)).status).toBe(204);
  expect((await ada('DELETE', url)).body.code).toBe('task_not_found');
  expect((await ada('GET', url)).body.code).toBe('task_not_found');
  expect((await ada('GET', '/v1/tasks?attachment=a.b:gone')).body.items).toEqual([]);
  expect((await tasks.db.$client.query('select * from attachments')).rows).not.toContainEqual(
    expect.objectContaining({ id: 'gone' }),
  );
});
