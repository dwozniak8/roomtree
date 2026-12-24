import { randomUUID } from 'node:crypto';
import { recordQueries } from '@roomtree/testing';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { sha256, type TestDrive, testDrive } from './helpers.js';

let drive: TestDrive;
beforeAll(async () => {
  drive = await testDrive({ env: { MAX_FILE_BYTES: '1000', MAX_SPACE_BYTES: '2000' } });
});
afterAll(() => drive.close());

const problem = (status: number, code: string) => ({ status, body: { code } });

test('a file is announced, uploaded and then visible to the room', async () => {
  const { room, as } = await drive.space({ ada: 'member', ben: 'viewer' });
  const [ada, ben] = [as('ada'), as('ben')];
  const input = { name: 'notes.txt', size: 5, contentType: 'text/plain', metadata: { a: 1 } };
  const announced = await ada('POST', `/v1/rooms/${room}/files`, input);
  expect(announced).toEqual({
    status: 201,
    body: {
      ...input,
      id: expect.any(String),
      roomId: room,
      folderId: null,
      uploaderId: 'ada',
      sha256: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      uploadedAt: null,
      links: null,
    },
  });
  const { id } = announced.body;

  // Before the content arrives, it looks to others as if there were no such file.
  const missing = await ben('GET', `/v1/files/${randomUUID()}`);
  const { requestId: _, ...expected } = missing.body;
  for (const response of [
    await ben('GET', `/v1/files/${id}`),
    await ben('PATCH', `/v1/files/${id}`, { name: 'x' }),
    await ben('DELETE', `/v1/files/${id}`),
    await drive.send(ben, id, 'hello'),
  ]) {
    expect(response).toMatchObject({ status: 404, body: expected });
  }
  expect((await ben('GET', `/v1/files?ids=${id}`)).body).toEqual({ items: [] });
  expect((await ada('GET', `/v1/files/${id}`)).body.uploadedAt).toBeNull();
  expect((await drive.server('GET', `/v1/files/${id}`)).status).toBe(200);
  // The list has only uploaded files, also for the uploader.
  expect((await ada('GET', `/v1/rooms/${room}/files`)).body.items).toEqual([]);

  const sent = await drive.send(ada, id, 'hello');
  expect(sent).toMatchObject({
    status: 200,
    body: { id, sha256: sha256('hello'), uploadedAt: expect.any(String) },
  });
  const { items } = (await ben('GET', `/v1/rooms/${room}/files`)).body;
  expect(items).toMatchObject([
    { id, sha256: sha256('hello'), links: { inline: expect.any(String) } },
  ]);
});

test('files are listed newest first, page by page', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  const ada = as('ada');
  const ids: string[] = [];
  for (const name of ['1', '2', '3'])
    ids.unshift((await drive.upload(ada, room, name, { name })).id);
  const first = (await ada('GET', `/v1/rooms/${room}/files?limit=2`)).body;
  expect(first.items.map((file: { id: string }) => file.id)).toEqual(ids.slice(0, 2));
  const second = (await ada('GET', `/v1/rooms/${room}/files?limit=2&cursor=${first.nextCursor}`))
    .body;
  expect(second.items.map((file: { id: string }) => file.id)).toEqual(ids.slice(2));
  expect(second.nextCursor).toBeNull();
  expect(await ada('GET', `/v1/rooms/${room}/files?folder=x`)).toMatchObject(
    problem(400, 'validation_failed'),
  );
});

test('hidden files and folders take the same queries as missing ones', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member', bob: 'admin' });
  const [ada, bob] = [as('ada'), as('bob')];
  const body = { name: 'x', isPrivate: true };
  const secret = (await bob('POST', `/v1/rooms/${space}/children`, body)).body.id;
  const file = await drive.upload(bob, secret, 'x');
  const folder = (await bob('POST', `/v1/rooms/${secret}/folders`, { name: 'x' })).body;
  // In a room of Ada, but not uploaded yet: only Bob can see it.
  const announced = { name: 'y', size: 1, contentType: 'text/plain' };
  const waiting = (await bob('POST', `/v1/rooms/${room}/files`, announced)).body;
  const requests = [
    ['GET', '/v1/files/', file.id],
    ['GET', '/v1/files?ids=', file.id],
    ['GET', '/v1/files/', waiting.id],
    ['DELETE', '/v1/folders/', folder.id],
  ] as const;
  for (const [method, url, id] of requests) {
    const load = async (one: string) => {
      const databases = { core: drive.core, drive: drive.db };
      const queries = await recordQueries(databases, () => ada(method, `${url}${one}`));
      // Metadata can be long, and reading it takes longer than finding nothing.
      expect(JSON.stringify(queries), url).not.toContain('metadata');
      return queries.map(({ text }) => text);
    };
    expect(await load(id), url).toEqual(await load(randomUUID()));
  }
});

test('files are loaded by ID, and what cannot be read is left out', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member', ben: 'member' });
  const { room: elsewhere, as: other } = await drive.space({ ada: 'member' });
  const { id: secret } = (
    await as('ben')('POST', `/v1/rooms/${space}/children`, { name: 'x', isPrivate: true })
  ).body;
  const mine = await drive.upload(as('ada'), room, 'a');
  const hidden = await drive.upload(as('ben'), secret, 'b');
  const foreign = await drive.upload(other('ada'), elsewhere, 'c');
  const last = await drive.upload(as('ben'), room, 'd');
  const ids = [last.id, hidden.id, foreign.id, randomUUID(), 'not-an-id', mine.id].join(',');
  const { status, body } = await as('ada')('GET', `/v1/files?ids=${ids}`);
  expect(status).toBe(200);
  expect(body.items.map((file: { id: string }) => file.id)).toEqual([last.id, mine.id]);
  expect((await drive.server('GET', `/v1/files?ids=${ids}`)).body.items).toHaveLength(4);
  const many = Array.from({ length: 101 }, () => randomUUID()).join(',');
  for (const query of ['', '?ids=', `?ids=${many}`]) {
    expect(await as('ada')('GET', `/v1/files${query}`)).toMatchObject(
      problem(400, 'validation_failed'),
    );
  }
});

test('the uploader and admins change and delete a file, others do not', async () => {
  const {
    id: space,
    room,
    as,
  } = await drive.space({
    ada: 'member',
    ben: 'member',
    eve: 'admin',
    vic: 'viewer',
  });
  const file = await drive.upload(as('ada'), room, 'x');
  const url = `/v1/files/${file.id}`;
  for (const who of ['ben', 'vic']) {
    for (const method of ['PATCH', 'DELETE'] as const) {
      const response = await as(who)(method, url, method === 'PATCH' ? { name: 'y' } : undefined);
      expect(response).toMatchObject(problem(403, 'not_file_uploader'));
    }
    expect(await drive.send(as(who), file.id, 'x')).toMatchObject(
      problem(403, 'not_file_uploader'),
    );
  }
  const changed = await as('ada')('PATCH', url, { name: 'zażółć.txt' });
  expect(changed.body).toMatchObject({ name: 'zażółć.txt', metadata: {}, sha256: file.sha256 });
  expect(changed.body.updatedAt > file.updatedAt).toBe(true);
  expect((await as('eve')('PATCH', url, { metadata: { b: 2 } })).body.metadata).toEqual({ b: 2 });
  expect(await as('ada')('PATCH', url, {})).toMatchObject(problem(400, 'validation_failed'));

  await drive.server('PUT', `/v1/rooms/${space}/members/ada`, { role: 'viewer' });
  expect(await as('ada')('PATCH', url, { name: 'y' })).toMatchObject(
    problem(403, 'insufficient_role'),
  );
  expect(await as('ada')('DELETE', url)).toMatchObject(problem(403, 'insufficient_role'));
  expect((await as('eve')('DELETE', url)).status).toBe(204);
  expect(await as('eve')('DELETE', url)).toMatchObject(problem(404, 'file_not_found'));
});

test('announcing a file needs a role, a valid name and an allowed size', async () => {
  const { room, as } = await drive.space({ ada: 'member', vic: 'viewer' });
  const url = `/v1/rooms/${room}/files`;
  const announce = (input: object) => as('ada')('POST', url, { name: 'x', size: 1, ...input });
  expect(await as('vic')('POST', url, { name: 'x', size: 1 })).toMatchObject(
    problem(403, 'insufficient_role'),
  );
  expect(await as('zoe')('POST', url, { name: 'x', size: 1 })).toMatchObject(
    problem(404, 'room_not_found'),
  );
  for (const input of [
    { name: '' },
    { name: '.' },
    { name: '..' },
    { name: 'a/b' },
    { name: 'a\\b' },
    { name: 'a\r\nb' },
    { name: 'a\u0085b' },
    { name: 'x'.repeat(256) },
    { size: -1 },
    { size: 1.5 },
    { sha256: 'abc' },
    { contentType: 'text' },
    { contentType: 'text/plain\r\nx: y' },
    { folderId: 'root' },
    { folder: 'x' },
  ]) {
    expect(await announce(input), JSON.stringify(input)).toMatchObject(
      problem(400, 'validation_failed'),
    );
  }
  expect(await announce({ metadata: { a: 'x'.repeat(17_000) } })).toMatchObject(
    problem(422, 'metadata_too_large'),
  );
  expect(await announce({ size: 1001 })).toMatchObject({
    status: 422,
    body: { code: 'file_too_large', errors: [{ field: 'size', message: 'At most 1000 bytes' }] },
  });
  const { body } = await announce({ name: '"quoted" 日本語.png' });
  expect(body).toMatchObject({
    name: '"quoted" 日本語.png',
    contentType: 'application/octet-stream',
  });
});

test('a file of the server key has no uploader', async () => {
  const { room, as } = await drive.space({ ada: 'member' });
  const { body } = await drive.server('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 1 });
  expect(body.uploaderId).toBeNull();
  expect(await drive.send(as('ada'), body.id, 'x')).toMatchObject(problem(404, 'file_not_found'));
  expect((await drive.send('server', body.id, 'x')).status).toBe(200);
  expect(await as('ada')('DELETE', `/v1/files/${body.id}`)).toMatchObject(
    problem(403, 'not_file_uploader'),
  );
});

test('many uploads at once cannot exceed the limit of a space', async () => {
  const { id: space, room, as } = await drive.space({ ada: 'member' });
  const usage = `/v1/spaces/${space}/usage`;
  expect((await drive.server('GET', usage)).body).toEqual({ usedBytes: 0, maxBytes: 2000 });
  const responses = await Promise.all(
    Array.from({ length: 12 }, () =>
      as('ada')('POST', `/v1/rooms/${room}/files`, { name: 'x', size: 300 }),
    ),
  );
  const accepted = responses.filter(({ status }) => status === 201);
  expect(accepted).toHaveLength(6);
  for (const response of responses.filter(({ status }) => status !== 201)) {
    expect(response).toMatchObject(problem(422, 'space_full'));
  }
  expect((await drive.server('GET', usage)).body.usedBytes).toBe(1800);
  await as('ada')('DELETE', `/v1/files/${accepted[0]?.body.id}`);
  expect((await drive.server('GET', usage)).body.usedBytes).toBe(1500);

  expect((await as('ada')('GET', usage)).status).toBe(401);
  for (const id of [room, randomUUID(), 'x']) {
    expect(await drive.server('GET', `/v1/spaces/${id}/usage`)).toMatchObject(
      problem(404, 'room_not_found'),
    );
  }
});
