import { createTasks, type Task } from '@roomtree/sdk/tasks';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

test('the SDK creates, finds, changes and detaches', async () => {
  const { room, token } = await tasks.space({ ada: 'member', ben: 'member' });
  const as = (user: string) => createTasks({ baseUrl: tasks.baseUrl, token: () => token(user) });
  const [ada, ben] = [as('ada'), as('ben')];
  const messages = [
    { type: 'chat.message', id: 'm1' },
    { type: 'mail.message', id: 'a/b?c&d=e,f' },
  ];
  const created = await ada.POST('/v1/rooms/{id}/tasks', {
    params: { path: { id: room } },
    body: { title: 'Answer', assigneeId: 'ben', attachments: messages },
  });
  expect(created.response.status).toBe(201);
  const task = created.data as Task;

  const own = await ben.GET('/v1/tasks', {
    params: { query: { assigneeId: 'me', state: 'todo' } },
  });
  expect(own.data).toEqual({ items: [task], nextCursor: null });
  // One and several things, with any characters in their IDs.
  for (const things of [messages.slice(1), messages]) {
    const attachment = things.map(({ type, id }) => `${type}:${id}`);
    const found = await ben.GET('/v1/tasks', { params: { query: { attachment } } });
    expect(found.data?.items).toEqual([task]);
  }

  const path = { id: task.id };
  const done = await ben.PATCH('/v1/tasks/{id}', { params: { path }, body: { state: 'done' } });
  expect(done.data).toMatchObject({ state: 'done', doneBy: 'ben' });
  for (const { type, id } of messages) {
    const params = { path: { ...path, type, attachmentId: id } };
    const url = '/v1/tasks/{id}/attachments/{type}/{attachmentId}';
    expect((await ada.DELETE(url, { params })).response.status).toBe(204);
  }
  expect((await ada.GET('/v1/tasks/{id}', { params: { path } })).data?.attachments).toEqual([]);
  const refused = await ben.DELETE('/v1/tasks/{id}', { params: { path } });
  expect(refused.error?.code).toBe('insufficient_role');
});
