import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestTasks, testTasks } from './helpers.js';

let tasks: TestTasks;
beforeAll(async () => {
  tasks = await testTasks();
});
afterAll(() => tasks.close());

type Space = Awaited<ReturnType<TestTasks['space']>>;
type Call = ReturnType<Space['as']>;

const add = async (call: Call, room: string, title: string, fields: object = {}) =>
  (await call('POST', `/v1/rooms/${room}/tasks`, { title, ...fields })).body.id as string;
const finish = (call: Call, id: string) => call('PATCH', `/v1/tasks/${id}`, { state: 'done' });

async function titles(call: Call, url: string): Promise<string[]> {
  const { status, body } = await call('GET', url);
  expect(status, JSON.stringify(body)).toBe(200);
  return body.items.map(({ title }: { title: string }) => title);
}

test('a room lists its tasks, and filters them', async () => {
  const { id: space, room, as } = await tasks.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const other = (await ada('POST', `/v1/rooms/${space}/children`, { name: 'Other' })).body.id;
  const thing = { attachments: [{ type: 'chat.message', id: 'm:1' }] };
  await add(ada, other, 'elsewhere', { assigneeId: 'ada', ...thing });
  const a = await add(ada, room, 'a', { assigneeId: 'ada' });
  const b = await add(ada, room, 'b', { assigneeId: 'ben', ...thing });
  await add(ada, room, 'c', thing);
  await add(ada, room, 'd', { assigneeId: 'ada' });
  await finish(ada, b);
  await finish(ada, a);

  const url = `/v1/rooms/${room}/tasks`;
  expect(await titles(ben, url)).toEqual(['d', 'c', 'b', 'a']);
  expect(await titles(ben, `${url}?state=todo`)).toEqual(['d', 'c']);
  // The last finished first.
  expect(await titles(ben, `${url}?state=done`)).toEqual(['a', 'b']);
  expect(await titles(ben, `${url}?assigneeId=ada`)).toEqual(['d', 'a']);
  expect(await titles(ben, `${url}?assigneeId=me`)).toEqual(['b']);
  expect(await titles(ada, `${url}?assigneeId=me&state=todo`)).toEqual(['d']);
  expect(await titles(ben, `${url}?attachment=chat.message:m:1`)).toEqual(['c', 'b']);
  expect(await titles(ben, `${url}?attachment=chat.message:m:1&state=done`)).toEqual(['b']);
  expect(await titles(ben, `${url}?attachment=drive.file:m:1`)).toEqual([]);
  expect(await titles(tasks.server, `${url}?assigneeId=ada`)).toEqual(['d', 'a']);
});

test('a UUID in any case finds the thing', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const id = 'A3BB189E-8BF9-4C4B-9C5B-1F2E3D4C5B6A';
  await add(ada, room, 'x', { attachments: [{ type: 'chat.message', id }] });
  for (const one of [id, id.toLowerCase()]) {
    expect(await titles(ada, `/v1/tasks?attachment=chat.message:${one}`)).toEqual(['x']);
  }
});

test('the list of a person has all their rooms, and no others', async () => {
  const { id: space, room, as } = await tasks.space({ ada: 'admin', ben: 'member' });
  const elsewhere = await tasks.space({ ada: 'admin', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const child = async (name: string, isPrivate: boolean) =>
    (await ada('POST', `/v1/rooms/${space}/children`, { name, isPrivate })).body.id;
  const [other, closed] = [await child('Other', false), await child('Closed', true)];
  await tasks.server('PUT', `/v1/rooms/${closed}/members/ben`, { role: 'member' });
  const thing = { attachments: [{ type: 'chat.message', id: 'shared' }] };
  const mine = { assigneeId: 'ben', ...thing };
  const ids = [
    await add(ada, room, 'here', mine),
    await add(ada, other, 'there', mine),
    await add(ada, closed, 'closed', mine),
    await add(ada, other, 'not mine', thing),
    await add(elsewhere.as('ada'), elsewhere.room, 'elsewhere', mine),
  ];
  const [, , hidden] = ids as [string, string, string];
  expect(await titles(ben, '/v1/tasks?assigneeId=me&state=todo')).toEqual([
    'closed',
    'there',
    'here',
  ]);
  await tasks.server('DELETE', `/v1/rooms/${closed}/members/ben`);

  const everything = ['not mine', 'there', 'here'];
  expect(await titles(ben, '/v1/tasks')).toEqual(everything);
  expect(await titles(ben, '/v1/tasks?attachment=chat.message:shared')).toEqual(everything);
  expect(await titles(ben, '/v1/tasks?assigneeId=me')).toEqual(['there', 'here']);
  expect(await titles(ben, '/v1/tasks?assigneeId=ben')).toEqual(['there', 'here']);
  expect(await titles(ben, `/v1/tasks?ids=${ids.join(',')}`)).toEqual([
    'here',
    'there',
    'not mine',
  ]);
  expect(await titles(elsewhere.as('ben'), '/v1/tasks?assigneeId=me')).toEqual(['elsewhere']);
  // Nothing about the hidden one: neither a page that is too short nor a cursor.
  const page = await ben('GET', '/v1/tasks?assigneeId=me&limit=2');
  expect([page.body.items.length, page.body.nextCursor]).toEqual([2, null]);
  await finish(ada, hidden);
  expect((await ben('GET', '/v1/tasks?state=done')).body).toEqual({ items: [], nextCursor: null });
  const alone = await ben('GET', `/v1/tasks?ids=${hidden}`);
  const missing = await ben('GET', '/v1/tasks?ids=019b0000-0000-7000-8000-000000000000');
  expect(alone.body).toEqual(missing.body);
});

test('tasks are loaded by ID, in the order asked for', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const ids = [await add(ada, room, 'a'), await add(ada, room, 'b')] as [string, string];
  const [a, b] = ids;
  expect(await titles(ada, `/v1/tasks?ids=${b},no,${a.toUpperCase()},${b}`)).toEqual(['b', 'a']);
  expect(await titles(tasks.server, `/v1/tasks?ids=${a}`)).toEqual(['a']);
  const many = Array.from({ length: 101 }, () => a).join(',');
  for (const query of [
    ...['ids=', `ids=${many}`, `ids=${a}&state=todo`, `ids=${a}&limit=1`, `ids=${a}&cursor=${a}`],
    ...[`ids=${a}&attachment=a.b:1`, `ids=${a}&assigneeId=me`, `ids=${a}&ids=${b}`],
  ]) {
    expect((await ada('GET', `/v1/tasks?${query}`)).body.code, query).toBe('validation_failed');
  }
});

test('wrong filters are refused, not ignored', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const id = await add(ada, room, 'a');
  const many = (count: number) => Array(count).fill('attachment=a.b:1').join('&');
  for (const url of ['/v1/tasks', `/v1/rooms/${room}/tasks`]) {
    for (const query of [
      ...['state=open', 'assigneeId=', 'attachment=m1', 'attachment=a.b:', 'attachment=:1'],
      ...['assignee=me', 'limit=0', 'limit=201', 'cursor=x', many(101), 'state=todo&state=done'],
      // A cursor belongs to one order.
      ...[`state=done&cursor=${id}`, `state=todo&cursor=1700000000000_${id}`],
      ...['state=done&cursor=99999999999999999999_1', 'cursor=%00'],
    ]) {
      const { status, body } = await ada('GET', `${url}?${query}`);
      expect([status, body.code], query).toEqual([400, 'validation_failed']);
    }
    expect(await titles(ada, `${url}?${many(100)}`)).toEqual([]);
  }
});

test('the server key has no list of its own', async () => {
  const { room, as } = await tasks.space({ ada: 'member' });
  await add(as('ada'), room, 'a');
  for (const query of ['', '?assigneeId=ada', '?assigneeId=me', '?attachment=a.b:1']) {
    const { status, body } = await tasks.server('GET', `/v1/tasks${query}`);
    expect([status, body.code]).toEqual([401, 'credentials_required']);
  }
  const me = await tasks.server('GET', `/v1/rooms/${room}/tasks?assigneeId=me`);
  expect(me).toMatchObject({
    status: 400,
    body: { code: 'validation_failed', errors: [{ field: 'assigneeId' }] },
  });
});

/** Reads all pages, and runs `between` before each page but the first. */
async function pages(call: Call, url: string, between: () => Promise<unknown> = async () => {}) {
  const found: string[] = [];
  let cursor: string | null = null;
  do {
    if (cursor) await between();
    const { body } = await call('GET', url + (cursor ? `&cursor=${cursor}` : ''));
    found.push(...body.items.map(({ title }: { title: string }) => title));
    cursor = body.nextCursor;
  } while (cursor);
  return found;
}

test.each(['room', 'person'])('the pages of a %s neither skip nor repeat', async (kind) => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const ids: string[] = [];
  for (let n = 0; n < 12; n += 1) ids.push(await add(ada, room, `t${n}`));
  const url = kind === 'room' ? `/v1/rooms/${room}/tasks?limit=3` : '/v1/tasks?limit=3';
  const newest = Array.from({ length: 12 }, (_, n) => `t${11 - n}`);
  expect(await pages(ada, url)).toEqual(newest);

  // Everything that is on a later or an earlier page changes, and new tasks appear.
  let round = 0;
  const change = async () => {
    round += 1;
    await add(ada, room, `new ${round}`);
    for (const id of ids) {
      await ada('PATCH', `/v1/tasks/${id}`, { metadata: { round }, state: 'done' });
      if (round % 2) await ada('PATCH', `/v1/tasks/${id}`, { state: 'todo' });
    }
  };
  expect(await pages(ada, url, change)).toEqual(newest);
});

test.each(['room', 'person'])('finished tasks of a %s keep their order', async (kind) => {
  const { room, as } = await tasks.space({ ada: 'member' });
  const ada = as('ada');
  const ids: string[] = [];
  for (let n = 0; n < 12; n += 1) ids.push(await add(ada, room, `t${n}`));
  const open = await add(ada, room, 'open');
  const order = [5, 0, 11, 3, 8, 1, 10, 2, 9, 4, 7, 6];
  for (const n of order) await finish(ada, ids[n] as string);
  // Some are finished in the same millisecond, where only the ID decides.
  await tasks.db.$client.query(
    'update tasks set done_at = (select min(done_at) from tasks where id = any($1)) where id = any($1)',
    [ids.slice(0, 7)],
  );
  const base = kind === 'room' ? `/v1/rooms/${room}/tasks` : '/v1/tasks';
  const url = `${base}?state=done&limit=2`;
  const expected = [7, 9, 10, 8, 11, 6, 5, 4, 3, 2, 1, 0].map((n) => `t${n}`);
  expect(await pages(ada, url)).toEqual(expected);

  const between = async () => {
    // Changing a finished task, or finishing it once more, does not move it.
    for (const id of ids) {
      await ada('PATCH', `/v1/tasks/${id}`, { description: `${Math.random()}`, state: 'done' });
    }
    // This one goes to the top, where the reader has already been.
    await ada('PATCH', `/v1/tasks/${open}`, { state: 'todo' });
    await finish(ada, open);
  };
  expect(await pages(ada, url, between)).toEqual(expected);
});
