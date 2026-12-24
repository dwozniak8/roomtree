import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

test('logs contain nothing of a task, also when the database fails', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const secret = {
    title: 'secret title',
    description: 'secret description',
    metadata: { secret: 'secret metadata' },
    clientId: 'secret client',
    attachments: [{ type: 'mail.message', id: 'secret-id' }],
  };
  const { title, description, metadata } = secret;
  const url = `/v1/rooms/${room}/tasks`;
  const { id } = (await ada('POST', url, secret)).body;
  const use = async () => {
    const other = { type: 'mail.message', id: 'secret-other' };
    return [
      await ada('POST', url, { ...secret, clientId: 'secret again' }),
      await ada('PATCH', `/v1/tasks/${id}`, { title, description, metadata }),
      await ada('POST', `/v1/tasks/${id}/attachments`, other),
      await ada('GET', '/v1/tasks?attachment=mail.message:secret-id&assigneeId=secret-person'),
      await ada('GET', '/v1/tasks?attachment=secret-wrong'),
      await ada('DELETE', `/v1/tasks/${id}/attachments/mail.message/secret-other`),
    ].map(({ status }) => status);
  };
  expect(await use()).toEqual([201, 200, 201, 200, 400, 204]);
  await tasks.db.$client.query('alter table attachments rename to broken');
  await tasks.db.$client.query('alter table tasks rename to broken_tasks');
  expect(await use()).toEqual([500, 500, 500, 500, 400, 500]);
  const logs = tasks.logs.join('');
  expect(logs).toContain('/v1/tasks/:id/attachments/:type/:attachmentId');
  expect(logs).toContain('Failed query');
  expect(logs).not.toMatch(/secret/);
});
