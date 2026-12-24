import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

const times = <T>(count: number, run: (n: number) => Promise<T>) =>
  Promise.all(Array.from({ length: count }, (_, n) => run(n)));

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
  await times(90, async (n) => {
    if (n % 3 === 0) return ada('DELETE', `${url}/a.b/old%20${n / 3}`);
    // Two people attach the same thing.
    if (n % 3 === 1) return ada('POST', url, { type: 'a.b', id: `new ${n}` });
    return ben('POST', url, { type: 'a.b', id: `new ${n - 1}` });
  });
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
  const seen = answers.map(({ body }) => `${body.doneAt} ${body.doneBy} ${body.updatedAt}`);
  expect(new Set(seen).size).toBe(1);
});
