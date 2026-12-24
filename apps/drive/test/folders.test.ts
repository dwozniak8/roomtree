import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type Call, recording, type TestDrive, testDrive } from './helpers.js';

const keys = new Set<string>();
let drive: TestDrive;
beforeAll(async () => {
  drive = await testDrive({ env: { MAX_SPACE_BYTES: '1000000' }, wrap: recording(keys) });
});
afterAll(() => drive.close());

const problem = (status: number, code: string) => ({ status, body: { code } });
const DEPTH = 32;

interface Folder {
  id: string;
  parentId: string | null;
  name: string;
}

async function setUp(roles: Record<string, string> = { ada: 'member', ben: 'member' }) {
  const space = await drive.space(roles);
  const { room } = space;
  const create = (who: Call, name: string, parentId?: string | null) =>
    who('POST', `/v1/rooms/${room}/folders`, { name, ...(parentId !== undefined && { parentId }) });
  return {
    ...space,
    create,
    /** Creates a folder and returns its ID. */
    folder: async (who: Call, name: string, parentId?: string) => {
      const { status, body } = await create(who, name, parentId);
      if (status !== 201) throw new Error(JSON.stringify(body));
      return body.id as string;
    },
    announce: (who: Call, input: object = {}) =>
      who('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 1, ...input }),
    folders: async (): Promise<Folder[]> => {
      const items: Folder[] = [];
      for (let cursor = ''; ; ) {
        const url = `/v1/rooms/${room}/folders?limit=200${cursor && `&cursor=${cursor}`}`;
        const { body } = await drive.server('GET', url);
        items.push(...body.items);
        if (!body.nextCursor) return items;
        cursor = body.nextCursor;
      }
    },
  };
}

/** The folders as paths, such as `a/b`. */
function paths(folders: Folder[]): string[] {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const pathOf = ({ parentId, name }: Folder): string => {
    if (parentId === null) return name;
    const parent = byId.get(parentId);
    if (!parent) throw new Error('A folder without its parent');
    return `${pathOf(parent)}/${name}`;
  };
  return folders.map(pathOf).sort();
}

const names = (count: number, prefix = 'd') =>
  Array.from({ length: count }, (_, index) => `${prefix}${index}`);

async function expectConsistent() {
  const { expected, rows, stored, wrongUsage } = await drive.check(keys);
  expect(rows).toEqual(expected);
  expect(stored).toEqual(expected);
  expect(wrongUsage).toEqual([]);
}

test('folders are created, renamed, moved, listed and deleted', async () => {
  const { room, as, create, folders } = await setUp({ ada: 'member', vic: 'viewer' });
  const [ada, vic] = [as('ada'), as('vic')];
  const created = await create(ada, 'Photos');
  expect(created).toEqual({
    status: 201,
    body: {
      id: expect.any(String),
      roomId: room,
      parentId: null,
      name: 'Photos',
      createdBy: 'ada',
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    },
  });
  const top = created.body.id;
  const inner = (await create(ada, '2026', top)).body;
  expect(inner.parentId).toBe(top);
  const other = (await create(drive.server, 'Other', null)).body;
  expect(other.createdBy).toBeNull();

  const first = (await vic('GET', `/v1/rooms/${room}/folders?limit=2`)).body;
  expect(first.items).toEqual([created.body, inner]);
  const second = await vic('GET', `/v1/rooms/${room}/folders?limit=2&cursor=${first.nextCursor}`);
  expect(second.body).toEqual({ items: [other], nextCursor: null });

  const moved = await ada('PATCH', `/v1/folders/${inner.id}`, { name: 'New', parentId: other.id });
  expect(moved).toMatchObject({ status: 200, body: { name: 'New', parentId: other.id } });
  expect(moved.body.updatedAt > inner.updatedAt).toBe(true);
  expect(paths(await folders())).toEqual(['Other', 'Other/New', 'Photos']);
  const up = await ada('PATCH', `/v1/folders/${inner.id}`, { parentId: null });
  expect(up.body).toMatchObject({ name: 'New', parentId: null });

  expect((await ada('DELETE', `/v1/folders/${top}`)).status).toBe(204);
  expect(await ada('DELETE', `/v1/folders/${top}`)).toMatchObject(problem(404, 'folder_not_found'));
  expect(paths(await folders())).toEqual(['New', 'Other']);
});

test('names are valid, and unique within a parent, compared exactly', async () => {
  const { as, create, folder } = await setUp();
  const ada = as('ada');
  const top = await folder(ada, 'a');
  expect(await create(as('ben'), 'a')).toMatchObject(problem(409, 'folder_name_taken'));
  // The same letter, written in two ways, is two names.
  for (const name of ['A', 'a ', '\u017c', 'z\u0307']) {
    expect((await create(ada, name)).status, name).toBe(201);
  }
  const inner = await folder(ada, 'a', top);
  expect(await create(ada, 'a', top)).toMatchObject(problem(409, 'folder_name_taken'));
  expect(await ada('PATCH', `/v1/folders/${inner}`, { parentId: null })).toMatchObject(
    problem(409, 'folder_name_taken'),
  );
  expect(await ada('PATCH', `/v1/folders/${top}`, { name: 'A' })).toMatchObject(
    problem(409, 'folder_name_taken'),
  );
  // Its own name is not taken.
  expect((await ada('PATCH', `/v1/folders/${top}`, { name: 'a', parentId: null })).status).toBe(
    200,
  );
  for (const name of ['', '.', '..', 'a/b', 'a\\b', 'a\nb', 'x'.repeat(256)]) {
    expect(await create(ada, name)).toMatchObject(problem(400, 'validation_failed'));
  }
  expect(await ada('PATCH', `/v1/folders/${top}`, {})).toMatchObject(
    problem(400, 'validation_failed'),
  );
  expect((await create(ada, '日'.repeat(255))).status).toBe(201);
  const race = await Promise.all(Array.from({ length: 8 }, () => create(ada, 'race')));
  expect(race.map(({ status }) => status).sort()).toEqual([201, ...Array(7).fill(409)]);
});

test('only the creator and admins change a folder', async () => {
  const at = await setUp({ ada: 'member', ben: 'member', eve: 'admin', vic: 'viewer' });
  const { id: space, as, create, folder } = at;
  const id = await folder(as('ada'), 'a');
  const rename = (who: string, name: string) => as(who)('PATCH', `/v1/folders/${id}`, { name });
  const refused = problem(403, 'insufficient_role');
  expect(await create(as('vic'), 'x')).toMatchObject(refused);
  expect(await rename('ben', 'b')).toMatchObject(refused);
  expect(await rename('vic', 'b')).toMatchObject(refused);
  expect(await as('vic')('DELETE', `/v1/folders/${id}`)).toMatchObject(refused);
  expect((await rename('ada', 'b')).status).toBe(200);
  expect((await rename('eve', 'c')).status).toBe(200);
  expect((await drive.server('PATCH', `/v1/folders/${id}`, { name: 'd' })).status).toBe(200);
  await drive.server('PUT', `/v1/rooms/${space}/members/ada`, { role: 'viewer' });
  expect(await rename('ada', 'e')).toMatchObject(refused);
  const ofServer = await folder(drive.server, 'server');
  expect(await as('ben')('PATCH', `/v1/folders/${ofServer}`, { name: 'x' })).toMatchObject(refused);
});

test('a hidden folder and a missing one give the same answers', async () => {
  const at = await setUp({ ada: 'member', ben: 'member' });
  const { id: space, room, as } = at;
  const ben = as('ben');
  const { id: secret } = (
    await ben('POST', `/v1/rooms/${space}/children`, { name: 'x', isPrivate: true })
  ).body;
  const hidden = (await ben('POST', `/v1/rooms/${secret}/folders`, { name: 'x' })).body.id;
  const file = await drive.upload(as('ada'), room, 'x');
  const mine = await at.folder(as('ada'), 'mine');
  const answers = async (id: string) => {
    const ada = as('ada');
    const responses = [
      await ada('PATCH', `/v1/folders/${id}`, { name: 'y' }),
      await ada('DELETE', `/v1/folders/${id}`),
      await ada('PATCH', `/v1/folders/${mine}`, { parentId: id }),
      await ada('PATCH', `/v1/files/${file.id}`, { folderId: id }),
      await ada('GET', `/v1/rooms/${room}/files?folderId=${id}`),
      await at.create(ada, 'z', id),
      await at.announce(ada, { folderId: id }),
      await at.announce(ada, { folderId: id, folderPath: ['z'] }),
    ];
    return responses.map(({ status, body }) => [status, body.code]);
  };
  const expected = Array(8).fill([404, 'folder_not_found']);
  expect(await answers(hidden)).toEqual(expected);
  expect(await answers(randomUUID())).toEqual(expected);
  expect(await as('ada')('DELETE', '/v1/folders/x')).toMatchObject(
    problem(404, 'folder_not_found'),
  );
  expect(await as('zoe')('GET', `/v1/rooms/${room}/folders`)).toMatchObject(
    problem(404, 'room_not_found'),
  );
});

test('a file is put into a folder, moved, and listed by folder', async () => {
  const { room, as, folder, announce } = await setUp();
  const ada = as('ada');
  const [a, b] = [await folder(ada, 'a'), await folder(ada, 'b')];
  const inner = await folder(ada, 'inner', a);
  const inTop = await drive.upload(ada, room, '1');
  const inA = await drive.upload(ada, room, '2', { folderId: a });
  const second = await drive.upload(ada, room, '3', { folderId: a });
  const inInner = await drive.upload(ada, room, '4', { folderId: inner });
  await announce(ada, { folderId: a });
  expect([inTop.folderId, inA.folderId]).toEqual([null, a]);
  const list = async (query: string) =>
    (await as('ben')('GET', `/v1/rooms/${room}/files?${query}`)).body;
  const ids = async (query: string) =>
    (await list(query)).items.map(({ id }: { id: string }) => id);
  expect(await ids('')).toEqual([inInner.id, second.id, inA.id, inTop.id]);
  expect(await ids('folderId=root')).toEqual([inTop.id]);
  expect(await ids(`folderId=${a}`)).toEqual([second.id, inA.id]);
  const page = await list(`folderId=${a}&limit=1`);
  expect(await ids(`folderId=${a}&limit=1&cursor=${page.nextCursor}`)).toEqual([inA.id]);
  expect((await ada('GET', `/v1/rooms/${room}/files?folderId=x`)).status).toBe(400);

  const move = (folderId: string | null, extra: object = {}) =>
    ada('PATCH', `/v1/files/${inA.id}`, { folderId, ...extra });
  expect((await move(b, { name: 'new' })).body).toMatchObject({ folderId: b, name: 'new' });
  expect(await ids(`folderId=${b}`)).toEqual([inA.id]);
  expect((await ada('PATCH', `/v1/files/${inA.id}`, { name: 'y' })).body.folderId).toBe(b);
  expect((await move(null)).body.folderId).toBeNull();
  expect(await as('ben')('PATCH', `/v1/files/${inA.id}`, { folderId: b })).toMatchObject(
    problem(403, 'not_file_uploader'),
  );
});

test('a folder that is deleted while a file moves into it takes the file with it', async () => {
  const { room, as, folder } = await setUp();
  const ada = as('ada');
  const target = await folder(ada, 'a');
  const file = await drive.upload(ada, room, 'x');
  let both: Promise<{ status: number }[]> | undefined;
  await drive.db.transaction(async (tx) => {
    // Holds the move back after it has found the folder.
    await tx.execute(sql`select id from files where id = ${file.id} for update`);
    const moved = ada('PATCH', `/v1/files/${file.id}`, { folderId: target });
    await sleep(200);
    both = Promise.all([moved, ada('DELETE', `/v1/folders/${target}`)]);
    await sleep(200);
  });
  expect((await both)?.map(({ status }) => status)).toEqual([200, 204]);
  expect((await ada('GET', `/v1/files/${file.id}`)).status).toBe(404);
  await expectConsistent();
});

test('a file that is uploaded while its folder is being deleted leaves nothing behind', async () => {
  const { room, as, folder, announce } = await setUp();
  const ada = as('ada');
  const target = await folder(ada, 'a');
  const [first, second] = [
    (await announce(ada, { folderId: target })).body.id,
    (await announce(ada, { folderId: target })).body.id,
  ];
  let deleted: Promise<{ status: number }> | undefined;
  await drive.db.transaction(async (tx) => {
    // Holds the deletion back after it has started, so that the upload is newer than its start.
    await tx.execute(sql`select id from files where id = ${first} for update`);
    deleted = ada('DELETE', `/v1/folders/${target}`);
    await sleep(200);
    expect((await drive.send(ada, second, 'x')).status).toBe(200);
  });
  expect((await deleted)?.status).toBe(204);
  expect((await ada('GET', `/v1/rooms/${room}/files`)).body.items).toEqual([]);
  await expectConsistent();
});

/** Holds the lock of a room, as a large deletion does, until `during` has ended. */
const whileLocked = <T>(room: string, during: () => Promise<T>) =>
  drive.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${room}, 0))`);
    return during();
  });

test('requests that wait for one room leave connections for the others', async () => {
  const { id: space, room, as, folder } = await setUp({ ada: 'admin' });
  const ada = as('ada');
  const id = await folder(ada, 'a');
  const files = await Promise.all(names(4).map((name) => drive.upload(ada, room, name)));
  const other = (await drive.server('POST', `/v1/rooms/${space}/children`, { name: 'B' })).body.id;
  const [start, end] = [room.slice(0, 24), room.slice(24)];
  // However the ID is written, it is one room.
  const ids = [room, room.toUpperCase(), start.toUpperCase() + end, start + end.toUpperCase()];
  const statuses = await whileLocked(room, async () => {
    const waiting = Array.from({ length: 40 }, (_, index) => {
      const url = `/v1/rooms/${ids[(index >> 2) % 4]}`;
      const change = [
        () => ada('POST', `${url}/files`, { name: 'x', size: 1, folderPath: ['b'] }),
        () => ada('POST', `${url}/folders`, { name: `c${index}` }),
        () => ada('PATCH', `/v1/files/${files[index % 4]?.id}`, { folderId: id }),
        () => ada('DELETE', `/v1/folders/${id}`),
      ][index % 4] as () => Promise<{ status: number }>;
      return change();
    });
    await sleep(300);
    const start = performance.now();
    const answers = await Promise.all([
      drive.server('GET', '/health/ready'),
      ada('GET', `/v1/rooms/${other}/files`),
      ada('GET', `/v1/rooms/${room}/folders`),
      ada('POST', `/v1/rooms/${other}/files`, { name: 'x', size: 1, folderPath: ['a'] }),
    ]);
    expect(answers.map(({ status }) => status)).toEqual([200, 200, 200, 201]);
    expect(performance.now() - start).toBeLessThan(1_000);
    const all = (await Promise.all(waiting)).map(({ status }) => status);
    // They give up together, and not one group after another.
    expect(performance.now() - start).toBeLessThan(8_000);
    return all;
  });
  expect(new Set(statuses)).toEqual(new Set([503]));
  expect((await ada('POST', `/v1/rooms/${room}/folders`, { name: 'later' })).status).toBe(201);
});

test('uploads are finished while other requests wait for the room', async () => {
  const { room, as, create, announce } = await setUp();
  const ada = as('ada');
  const ids = await Promise.all(names(20).map(async () => (await announce(ada)).body.id));
  let waiting: Promise<{ status: number }>[] = [];
  await whileLocked(room, async () => {
    waiting = names(20).map((name) => create(ada, name));
    await sleep(300);
    const start = performance.now();
    const sent = await Promise.all(ids.map((id) => drive.send(ada, id, 'x')));
    expect(new Set(sent.map(({ status }) => status))).toEqual(new Set([200]));
    expect(performance.now() - start).toBeLessThan(2_000);
  });
  expect(new Set((await Promise.all(waiting)).map(({ status }) => status))).toEqual(new Set([201]));
  await expectConsistent();
});

test('access is checked again after waiting for a file', async () => {
  const { id: space, room, as, announce } = await setUp({ ada: 'member', eve: 'admin' });
  const [ada, eve] = [as('ada'), as('eve')];
  const { id } = (await announce(ada)).body;
  const whileWaiting = async (
    requests: () => Promise<{ status: number; body: unknown }>[],
    change: () => Promise<unknown>,
  ) => {
    let waiting: ReturnType<typeof requests> = [];
    await drive.db.transaction(async (tx) => {
      await tx.execute(sql`select id from files where id = ${id} for update`);
      waiting = requests();
      await sleep(300);
      await change();
    });
    return Promise.all(waiting);
  };
  const member = `/v1/rooms/${space}/members`;
  const all = (who: typeof ada) => [
    who('PATCH', `/v1/files/${id}`, { name: 'y' }),
    who('PATCH', `/v1/files/${id}`, { folderId: null }),
    who('DELETE', `/v1/files/${id}`),
  ];
  const removed = await whileWaiting(
    () => [...all(ada), drive.send(ada, id, 'x')],
    () => drive.server('DELETE', `${member}/ada`),
  );
  expect(removed).toMatchObject(Array(4).fill(problem(404, 'file_not_found')));

  await drive.server('PUT', `${member}/ada`, { role: 'member' });
  expect((await drive.send(ada, id, 'x')).status).toBe(200);
  // An admin who is only a member now can no longer change the files of others.
  const demoted = await whileWaiting(
    () => all(eve),
    () => drive.server('PUT', `${member}/eve`, { role: 'member' }),
  );
  expect(demoted).toMatchObject(Array(3).fill(problem(403, 'not_file_uploader')));
  const { body } = await ada('GET', `/v1/rooms/${room}/files`);
  expect(body.items).toMatchObject([{ id, name: 'x' }]);
  await expectConsistent();
});

test('requests that wait for a file that is locked leave connections for the others', async () => {
  const { room, as, announce } = await setUp({ ada: 'admin' });
  const ada = as('ada');
  const { id } = (await announce(ada)).body;
  await drive.db.transaction(async (tx) => {
    await tx.execute(sql`select id from files where id = ${id} for update`);
    const waiting = Array.from({ length: 30 }, (_, index) =>
      [
        () => ada('PATCH', `/v1/files/${id}`, { name: 'y' }),
        () => ada('DELETE', `/v1/files/${id}`),
        () => drive.send(ada, id, 'x'),
      ][index % 3]?.(),
    );
    await sleep(500);
    const start = performance.now();
    expect((await ada('GET', `/v1/rooms/${room}/files`)).status).toBe(200);
    expect(performance.now() - start).toBeLessThan(1_000);
    const statuses = (await Promise.all(waiting)).map((response) => response?.status);
    expect(new Set(statuses)).toEqual(new Set([503]));
  });
  await expectConsistent();
});

test('a role is checked again after waiting for the room', async () => {
  const at = await setUp({ ada: 'member', ben: 'member' });
  const { id: space, room, as, create, folder, announce, folders } = at;
  const [ada, ben] = [as('ada'), as('ben')];
  const mine = await folder(ada, 'mine');
  const bens = await folder(ben, 'bens');
  const file = await drive.upload(ada, room, 'x');
  const attempt = () => [
    ada('PATCH', `/v1/folders/${mine}`, { name: 'new' }),
    ada('DELETE', `/v1/folders/${mine}`),
    create(ada, 'x'),
    announce(ada),
    announce(ada, { folderPath: ['mine'] }),
    ada('PATCH', `/v1/files/${file.id}`, { folderId: mine }),
  ];
  const codes = async (requests: Promise<{ body?: { code: string } }>[]) =>
    (await Promise.all(requests)).map(({ body }) => body?.code);
  const lockedOut = async (change: () => Promise<unknown>) => {
    let requests: ReturnType<typeof attempt> = [];
    await whileLocked(room, async () => {
      requests = attempt();
      await sleep(300);
      await change();
    });
    return codes(requests);
  };

  const demoted = await lockedOut(() =>
    drive.server('PUT', `/v1/rooms/${space}/members/ada`, { role: 'viewer' }),
  );
  expect(demoted).toEqual(Array(6).fill('insufficient_role'));
  await drive.server('PUT', `/v1/rooms/${space}/members/ada`, { role: 'member' });
  const removed = await lockedOut(() => drive.server('DELETE', `/v1/rooms/${space}/members/ada`));
  const [folderGone, roomGone] = ['folder_not_found', 'room_not_found'];
  const gone = [folderGone, folderGone, roomGone, roomGone, roomGone, 'file_not_found'];
  expect(removed).toEqual(gone);
  await drive.server('PUT', `/v1/rooms/${space}/members/ada`, { role: 'member' });
  const disable = (disabled: boolean) =>
    drive.server('PUT', '/v1/users/ada', { name: 'ada', disabled });
  expect(await lockedOut(() => disable(true))).toEqual(gone);
  await disable(false);
  expect(await lockedOut(() => drive.server('DELETE', '/v1/users/ada'))).toEqual(gone);

  expect(paths(await folders())).toEqual(['bens', 'mine']);
  // An admin who is only a member now may no longer delete the files of others.
  await announce(as('ben'), { folderId: bens });
  await drive.server('PUT', `/v1/users/eve`, { name: 'eve' });
  await drive.server('PUT', `/v1/rooms/${space}/members/eve`, { role: 'admin' });
  let refused: Promise<unknown>[] = [];
  await whileLocked(room, async () => {
    const eve = as('eve');
    refused = [
      eve('DELETE', `/v1/folders/${bens}`),
      eve('PATCH', `/v1/folders/${bens}`, { name: 'x' }),
    ];
    await sleep(300);
    await drive.server('PUT', `/v1/rooms/${space}/members/eve`, { role: 'member' });
  });
  expect(await Promise.all(refused)).toMatchObject([
    problem(403, 'not_file_uploader'),
    problem(403, 'insufficient_role'),
  ]);
});

test('an ID in capital letters leads to the same lock', async () => {
  const { room, create, as } = await setUp();
  let created: Promise<unknown> | undefined;
  await whileLocked(room, async () => {
    created = as('ada')('POST', `/v1/rooms/${room.toUpperCase()}/folders`, { name: 'a' });
    expect(await Promise.race([created, sleep(300, 'waits')])).toBe('waits');
  });
  expect(await created).toMatchObject({ status: 201, body: { roomId: room } });
  expect((await create(as('ada'), 'a')).status).toBe(409);
});

test('a path is found or created, below a folder or the top', async () => {
  const { room, as, folder, folders, announce } = await setUp();
  const ada = as('ada');
  const start = await folder(as('ben'), 'start');
  const first = await announce(ada, { folderPath: ['Photos', '2026'] });
  expect(first.status).toBe(201);
  const again = await announce(as('ben'), { folderPath: ['Photos', '2026'] });
  expect(again.body.folderId).toBe(first.body.folderId);
  await announce(ada, { folderPath: ['Photos', '2025'] });
  await announce(ada, { folderId: start, folderPath: ['Photos', '2026'] });
  expect((await announce(ada, { folderId: start, folderPath: [] })).body.folderId).toBe(start);
  expect((await announce(ada, { folderId: null, folderPath: [] })).body.folderId).toBeNull();
  const all = [
    'Photos',
    'Photos/2025',
    'Photos/2026',
    'start',
    'start/Photos',
    'start/Photos/2026',
  ];
  expect(paths(await folders())).toEqual(all);
  const { items } = (await ada('GET', `/v1/rooms/${room}/folders`)).body;
  const created = items.find(({ id }: Folder) => id === first.body.folderId);
  expect(created.createdBy).toBe('ada');

  for (const folderPath of [['a', '..'], ['a/b'], [''], 'a', names(DEPTH + 1)]) {
    expect(await announce(ada, { folderPath })).toMatchObject(problem(400, 'validation_failed'));
  }
  // A refused file leaves no folders behind.
  expect(await announce(ada, { size: 1_000_001, folderPath: ['big'] })).toMatchObject(
    problem(422, 'space_full'),
  );
  expect(paths(await folders())).toEqual(all);
});

test('folders are at most 32 levels deep', async () => {
  const { as, create, folder, folders, announce } = await setUp();
  const ada = as('ada');
  const deepest = (await announce(ada, { folderPath: names(DEPTH) })).body.folderId;
  const refused = problem(422, 'invalid_folder_move');
  expect(await create(ada, 'x', deepest)).toMatchObject(refused);
  expect(await announce(ada, { folderId: deepest, folderPath: ['x'] })).toMatchObject(refused);
  const above = (await folders()).find(({ name }) => name === `d${DEPTH - 2}`)?.id as string;
  expect(await announce(ada, { folderId: above, folderPath: ['x', 'y'] })).toMatchObject(refused);

  // A folder with two levels below it needs three.
  const branch = await folder(ada, 'branch');
  await announce(ada, { folderId: branch, folderPath: ['p', 'q'] });
  const level = async (depth: number) =>
    (await folders()).find(({ name }) => name === `d${depth - 1}`)?.id;
  const move = async (depth: number) =>
    ada('PATCH', `/v1/folders/${branch}`, { parentId: await level(depth) });
  expect(await move(DEPTH - 2)).toMatchObject(refused);
  expect((await move(DEPTH - 3)).status).toBe(200);
  expect(Math.max(...paths(await folders()).map((path) => path.split('/').length))).toBe(DEPTH);
});

test('a move and a new folder at once cannot exceed the 32 levels', async () => {
  const { as, create, folder, folders, announce } = await setUp();
  const ada = as('ada');
  const deep = (await announce(ada, { folderPath: names(DEPTH - 2) })).body.folderId;
  for (let round = 0; round < 20; round += 1) {
    const branch = await folder(ada, 'branch');
    const inner = await folder(ada, 'inner', branch);
    const results = await Promise.all([
      ada('PATCH', `/v1/folders/${branch}`, { parentId: deep }),
      round % 2 ? create(ada, 'x', inner) : announce(ada, { folderId: inner, folderPath: ['x'] }),
    ]);
    expect(results.filter(({ status }) => status === 422)).toHaveLength(1);
    const levels = paths(await folders()).map((path) => path.split('/').length);
    expect(Math.max(...levels)).toBeLessThanOrEqual(DEPTH);
    await ada('DELETE', `/v1/folders/${branch}`);
  }
});

test('a folder cannot be moved into itself, also not by two moves at once', async () => {
  const { as, folder, folders } = await setUp();
  const ada = as('ada');
  const [a, b] = [await folder(ada, 'a'), await folder(ada, 'b')];
  const inner = await folder(ada, 'inner', a);
  const move = (id: string, parentId: string | null) =>
    ada('PATCH', `/v1/folders/${id}`, { parentId });
  for (const target of [a, inner]) {
    expect(await move(a, target)).toMatchObject(problem(422, 'invalid_folder_move'));
  }
  for (let round = 0; round < 30; round += 1) {
    const results = await Promise.all([move(a, b), move(b, a)]);
    expect(results.map(({ status }) => status).sort()).toEqual([200, 422]);
    // Does not end if there is a circle.
    expect(paths(await folders())).toHaveLength(3);
    await Promise.all([move(a, null), move(b, null)]);
  }
});

test('many uploads at once create each folder of a path once', async () => {
  const { as, folders, announce } = await setUp();
  const uploads = Array.from({ length: 60 }, (_, index) =>
    announce(as(index % 2 ? 'ada' : 'ben'), { folderPath: ['a', `b${index % 3}`, 'c'] }),
  );
  const responses = await Promise.all(uploads);
  expect(new Set(responses.map(({ status }) => status))).toEqual(new Set([201]));
  expect(new Set(responses.map(({ body }) => body.folderId)).size).toBe(3);
  expect(await folders()).toHaveLength(7);
});

test('a folder is deleted with everything in it, if all the files are yours', async () => {
  const at = await setUp({ ada: 'member', ben: 'member', eve: 'admin' });
  const { id: space, room, as, folder, folders, announce } = at;
  const [ada, ben] = [as('ada'), as('ben')];
  const used = async () => (await drive.server('GET', `/v1/spaces/${space}/usage`)).body.usedBytes;
  const top = await folder(ben, 'top');
  const kept = await drive.upload(ada, room, 'kept', { folderPath: ['other', 'top'] });
  const mine = await drive.upload(ada, room, 'mine', { folderId: top, folderPath: ['a', 'b'] });
  await announce(ada, { folderId: top, size: 10 });
  const theirs = (await announce(ben, { folderId: top, folderPath: ['a'], size: 20 })).body;

  // Also a file that Ada cannot see yet.
  expect((await ada('GET', `/v1/files/${theirs.id}`)).status).toBe(404);
  expect(await ada('DELETE', `/v1/folders/${top}`)).toMatchObject(
    problem(403, 'not_file_uploader'),
  );
  expect([await used(), (await folders()).length]).toEqual([38, 5]);
  await ben('DELETE', `/v1/files/${theirs.id}`);
  const ofServer = (await announce(drive.server, { folderId: top })).body;
  expect(await ada('DELETE', `/v1/folders/${top}`)).toMatchObject(
    problem(403, 'not_file_uploader'),
  );
  await drive.server('DELETE', `/v1/files/${ofServer.id}`);

  // Ben created the folder, but only the files count.
  expect((await ada('DELETE', `/v1/folders/${top}`)).status).toBe(204);
  expect(paths(await folders())).toEqual(['other', 'other/top']);
  expect(await used()).toBe(4);
  expect((await ada('GET', `/v1/files/${mine.id}`)).status).toBe(404);
  expect((await fetch(drive.local(mine.links.download))).status).toBe(404);
  expect((await ada('GET', `/v1/files/${kept.id}`)).status).toBe(200);
  expect((await as('eve')('DELETE', `/v1/folders/${kept.folderId}`)).status).toBe(204);
  expect(await used()).toBe(0);
  await expectConsistent();
});

test('the folders of a deleted room are deleted, and nothing new can appear', async () => {
  const { room, as, folder, announce } = await setUp();
  const ada = as('ada');
  await folder(ada, 'a');
  await drive.upload(ada, room, 'x', { folderPath: ['a', 'b'] });
  await drive.db.execute(sql`insert into deleted_rooms values (${room})`);
  // Core still has the room, as for a request that checked its access just before the deletion.
  const refused = problem(404, 'room_not_found');
  expect(await ada('POST', `/v1/rooms/${room}/folders`, { name: 'x' })).toMatchObject(refused);
  expect(await announce(ada, { folderPath: ['new'] })).toMatchObject(refused);
  await drive.server('DELETE', `/v1/rooms/${room}`);
  await drive.handleEvents();
  const { rows } = await drive.db.execute(sql`select id from folders where room_id = ${room}`);
  expect(rows).toEqual([]);
  await expectConsistent();
});

/** A simple tree in memory, which behaves as drive should. */
class Model {
  readonly folders = new Map<string, { parent: string | null; name: string }>();
  readonly files = new Map<string, string | null>();

  above(id: string | null): string[] {
    const folder = id === null ? undefined : this.folders.get(id);
    return id !== null && folder ? [id, ...this.above(folder.parent)] : [];
  }
  below(id: string): string[] {
    return [...this.folders.keys()].filter((other) => this.above(other).includes(id));
  }
  child(parent: string | null, name: string): string | undefined {
    return [...this.folders].find(([, f]) => f.parent === parent && f.name === name)?.[0];
  }
  height(id: string): number {
    const depths = this.below(id).map((other) => this.above(other).length);
    return Math.max(...depths) - this.above(id).length + 1;
  }
  move(id: string, parent: string | null, name: string): number {
    const above = this.above(parent);
    if (above.includes(id) || above.length + this.height(id) > DEPTH) return 422;
    if (![undefined, id].includes(this.child(parent, name))) return 409;
    this.folders.set(id, { parent, name });
    return 200;
  }
  remove(id: string): void {
    const gone = this.below(id);
    for (const [file, folder] of this.files) {
      if (folder && gone.includes(folder)) this.files.delete(file);
    }
    for (const folder of gone) this.folders.delete(folder);
  }
}

/** The same numbers for the same seed, so that a failure can be repeated. */
function random(seed: number) {
  let state = seed;
  return (limit: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
    return (state >> 8) % limit;
  };
}

test.each([1, 2, 3])('random operations end like in a simple model (seed %i)', async (seed) => {
  const { room, as, create, folders, announce } = await setUp();
  const ada = as('ada');
  const model = new Model();
  const pick = random(seed);
  const oneOf = <T>(items: T[]): T => items[pick(items.length)] as T;
  for (let step = 0; step < 150; step += 1) {
    const ids = [...model.folders.keys()];
    const place = oneOf([null, ...ids, ...ids]);
    const name = oneOf(names(4, 'n'));
    const action = ids.length ? pick(10) : 0;
    if (action < 3) {
      const { status, body } = await create(ada, name, place);
      const taken = model.child(place, name) !== undefined;
      const deep = model.above(place).length >= DEPTH;
      expect(status).toBe(deep ? 422 : taken ? 409 : 201);
      if (status === 201) model.folders.set(body.id, { parent: place, name });
    } else if (action < 5) {
      const path = Array.from({ length: 1 + pick(12) }, () => oneOf(names(4, 'n')));
      const { status, body } = await announce(ada, { folderId: place, folderPath: path });
      const existing = path.reduce<string | null | undefined>(
        (at, part) => (at === undefined ? undefined : model.child(at, part)),
        place,
      );
      const deep = model.above(place).length + path.length > DEPTH;
      expect(status).toBe(deep && existing === undefined ? 422 : 201);
      if (status !== 201) continue;
      const known = new Map((await folders()).map((folder) => [folder.id, folder]));
      for (const [id, { parentId: parent, name }] of known) model.folders.set(id, { parent, name });
      expect(model.above(body.folderId).length).toBe(model.above(place).length + path.length);
      model.files.set(body.id, body.folderId);
    } else if (action < 8) {
      const id = oneOf(ids);
      const { status } = await ada('PATCH', `/v1/folders/${id}`, { parentId: place, name });
      expect(status).toBe(model.move(id, place, name));
    } else if (action < 9 && model.files.size) {
      const file = oneOf([...model.files.keys()]);
      expect((await ada('PATCH', `/v1/files/${file}`, { folderId: place })).status).toBe(200);
      model.files.set(file, place);
    } else if (pick(3) === 0) {
      const id = oneOf(ids);
      expect((await ada('DELETE', `/v1/folders/${id}`)).status).toBe(204);
      model.remove(id);
    }
  }
  const byId = (a: [string, unknown], b: [string, unknown]) => (a[0] < b[0] ? -1 : 1);
  expect((await folders()).map(({ id, parentId: parent, name }) => [id, { parent, name }])).toEqual(
    [...model.folders].sort(byId),
  );
  const { rows } = await drive.db.execute<{ id: string; folder_id: string | null }>(
    sql`select id, folder_id from files where room_id = ${room} order by id`,
  );
  expect(rows.map((row) => [row.id, row.folder_id])).toEqual([...model.files].sort(byId));
  await expectConsistent();
});

test('a folder can be changed while many files keep coming', async () => {
  const { as, folder, announce } = await setUp();
  const ada = as('ada');
  const id = await folder(ada, 'a');
  let isBusy = true;
  const uploads = Array.from({ length: 30 }, async () => {
    while (isBusy) expect((await announce(ada, { folderId: id })).status).toBe(201);
  });
  try {
    for (const name of names(20)) {
      const start = performance.now();
      const answer = ada('PATCH', `/v1/folders/${id}`, { name });
      expect((await Promise.race([answer, sleep(3_000)]))?.status).toBe(200);
      expect(performance.now() - start).toBeLessThan(3_000);
    }
  } finally {
    isBusy = false;
    await Promise.all(uploads);
  }
});

test('everything at once neither blocks nor breaks the tree', async () => {
  const at = await setUp({ ada: 'admin' });
  const { id: space, room, as, create, folders, announce } = at;
  const ada = as('ada');
  // A second room shares the space, and so the row with its used bytes.
  const elsewhere = (await drive.server('POST', `/v1/rooms/${space}/children`, { name: 'B' })).body;
  const seen = new Map<number, unknown>();
  const workers = Array.from({ length: 10 }, async (_, worker) => {
    const pick = random(worker + 1);
    for (let step = 0; step < 40; step += 1) {
      const all = await folders();
      const some = () => all[pick(all.length || 1)]?.id ?? null;
      const [id, target] = [some(), some()];
      const run = [
        () => announce(ada, { folderPath: ['a', `b${pick(3)}`, `c${pick(3)}`] }),
        () => ada('POST', `/v1/rooms/${elsewhere.id}/files`, { name: 'x', size: 1 }),
        () => create(ada, `b${pick(5)}`, target),
        () => ada('PATCH', `/v1/folders/${id}`, { parentId: target }),
        () => ada('DELETE', `/v1/folders/${id}`),
        async () => {
          const { status, body } = await announce(ada, { size: 4, folderId: target });
          if (status !== 201) return { status, body };
          const [sent] = await Promise.all([
            drive.send(ada, body.id, 'text'),
            ada('PATCH', `/v1/files/${body.id}`, { folderId: id }),
            pick(2) ? ada('DELETE', `/v1/files/${body.id}`) : undefined,
          ]);
          return sent;
        },
      ][pick(6)] as () => Promise<{ status: number; body: unknown }>;
      const { status, body } = await run();
      seen.set(status, body);
    }
  });
  await Promise.all(workers);
  expect([...seen].filter(([status]) => ![200, 201, 204, 404, 409, 422].includes(status))).toEqual(
    [],
  );
  const { rows } = await drive.db.execute(sql`
    select f.id from files f left join folders d on d.id = f.folder_id and d.room_id = f.room_id
    where f.folder_id is not null and d.id is null and f.room_id = ${room}`);
  expect(rows).toEqual([]);
  expect(new Set(paths(await folders())).size).toBe((await folders()).length);
  await expectConsistent();
}, 60_000);
