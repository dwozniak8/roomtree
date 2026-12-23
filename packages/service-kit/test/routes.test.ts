import { afterAll, beforeAll, expect, test } from 'vitest';
import { SERVER_KEY, type TestApp, testApp } from './helpers.js';

let kit: TestApp;
beforeAll(async () => {
  kit = await testApp();
});
afterAll(() => kit.close());

const MISSING = '019b0000-0000-7000-8000-000000000000';

test('a token alone is enough to list rooms and create a child room', async () => {
  const ada = { sub: 'ada', roomId: 'solo', role: 'member', roomName: 'Solo' };
  const list = await kit.as(ada, 'GET', '/v1/rooms');
  expect(list).toMatchObject({
    status: 200,
    body: { items: [{ name: 'Solo', type: 'space', role: 'member' }], nextCursor: null },
  });
  const space = list.body.items[0];
  const child = await kit.as(ada, 'POST', `/v1/rooms/${space.id}/children`, {
    name: 'General',
    metadata: { color: 'red' },
  });
  expect(child).toMatchObject({
    status: 201,
    body: { parentId: space.id, type: 'room', role: 'admin', metadata: { color: 'red' } },
  });
  expect(child.body.createdAt).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
  expect(await kit.as(ada, 'GET', `/v1/rooms/${space.id}/children`)).toMatchObject({
    body: { items: [{ id: child.body.id }] },
  });
  expect(await kit.as(ada, 'GET', '/v1/me')).toMatchObject({
    status: 200,
    body: { user: { id: 'ada', name: 'Ada' }, room: { id: space.id }, role: 'member' },
  });
});

test('a token without access to its room still gets a profile', async () => {
  await kit.asServer('POST', '/v1/spaces', { name: 'Closed', externalId: 'closed' });
  const response = await kit.as({ sub: 'guest', roomId: 'closed' }, 'GET', '/v1/me');
  expect(response).toMatchObject({
    status: 200,
    body: { user: { id: 'guest' }, room: null, role: null },
  });
  const unknown = await kit.as({ roomId: 'typo' }, 'GET', '/v1/me');
  expect(unknown).toMatchObject({ status: 403, body: { code: 'token_room_not_found' } });
});

test('a missing and an inaccessible room look the same', async () => {
  const space = (await kit.asServer('POST', '/v1/spaces', { name: 'S', externalId: 's' })).body;
  const other = (await kit.asServer('POST', '/v1/spaces', { name: 'Other' })).body;
  const secret = await kit.asServer('POST', `/v1/rooms/${space.id}/children`, {
    name: 'Secret',
    isPrivate: true,
  });
  const claims = { sub: 'eve', roomId: 's', role: 'admin' };
  const requests = [
    ['GET', ''],
    ['PATCH', '', { name: 'x' }],
    ['DELETE', ''],
    ['GET', '/children'],
    ['POST', '/children', { name: 'x' }],
    ['GET', '/members'],
    ['PUT', '/members/eve', { role: 'admin' }],
    ['DELETE', '/members/eve'],
  ] as const;
  for (const [method, path, body] of requests) {
    const answers = [];
    for (const id of [MISSING, 'not-a-uuid', secret.body.id, other.id]) {
      const { status, body: problem } = await kit.as(
        claims,
        method,
        `/v1/rooms/${id}${path}`,
        body,
      );
      answers.push({ status, ...problem, requestId: '' });
    }
    expect(answers[0]).toMatchObject({ status: 404, code: 'room_not_found' });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  }
});

test('rooms can be changed and deleted', async () => {
  const claims = { sub: 'ada', roomId: 'edit', role: 'admin' };
  const space = (await kit.as(claims, 'GET', '/v1/me')).body.room;
  const child = (await kit.as(claims, 'POST', `/v1/rooms/${space.id}/children`, { name: 'a' }))
    .body;
  const url = `/v1/rooms/${child.id}`;
  expect(await kit.as(claims, 'PATCH', url, { name: 'b', isPrivate: true })).toMatchObject({
    status: 200,
    body: { name: 'b', isPrivate: true },
  });
  expect(await kit.as(claims, 'PATCH', `/v1/rooms/${space.id}`, { isPrivate: true })).toMatchObject(
    { status: 422, body: { code: 'space_cannot_be_private' } },
  );
  expect(await kit.as(claims, 'DELETE', url)).toMatchObject({ status: 204, body: undefined });
  expect(await kit.as(claims, 'GET', url)).toMatchObject({ status: 404 });
  expect(await kit.as(claims, 'DELETE', `/v1/rooms/${space.id}`)).toMatchObject({
    status: 403,
    body: { code: 'insufficient_role' },
  });
});

test('a misspelled field and a claimed external ID are refused', async () => {
  const claims = { sub: 'ada', roomId: 'strict', role: 'admin' };
  const { id } = (await kit.as(claims, 'GET', '/v1/me')).body.room;
  const create = (body: Record<string, unknown>) =>
    kit.as(claims, 'POST', `/v1/rooms/${id}/children`, body);
  expect(await create({ name: 'a', private: true })).toMatchObject({
    status: 400,
    body: { code: 'validation_failed' },
  });
  expect(await create({ name: 'a', externalId: 'theirs' })).toMatchObject({
    status: 403,
    body: { code: 'external_id_not_allowed' },
  });
  expect(await create({ name: 'a', metadata: { big: 'x'.repeat(17_000) } })).toMatchObject({
    status: 422,
    body: { code: 'metadata_too_large' },
  });
});

test('deeply nested metadata is a client mistake, not a server error', async () => {
  const { id } = (await kit.asServer('POST', '/v1/spaces', { name: 'Deep' })).body;
  // Under 16 KB, but too deep for `JSON.stringify`, so it is sent as text.
  const create = async (depth: number) => {
    const response = await kit.app.inject({
      method: 'POST',
      url: `/v1/rooms/${id}/children`,
      headers: { 'x-roomtree-key': SERVER_KEY, 'content-type': 'application/json' },
      payload: `{"name":"a","metadata":{"a":${'['.repeat(depth)}${']'.repeat(depth)}}}`,
    });
    return response.statusCode === 201 ? 'created' : response.json().code;
  };
  // Where the stack runs out depends on who serializes and on the machine, so start well below it.
  const outcomes = new Set<string>();
  for (let depth = 100; depth <= 8_000; depth += 100) outcomes.add(await create(depth));
  expect([...outcomes]).toEqual(['created', 'metadata_too_large']);
});

test('members are managed by URL-encoded user ID, and only the server sees emails', async () => {
  const id = 'użytkownik/1@example.com';
  const user = `/v1/users/${encodeURIComponent(id)}`;
  const profile = { name: 'Jan', email: 'jan@example.com' };
  expect(await kit.asServer('PUT', user, profile)).toMatchObject({ status: 200, body: { id } });
  const space = (await kit.asServer('POST', '/v1/spaces', { name: 'M', externalId: 'm' })).body;
  const members = `/v1/rooms/${space.id}/members`;
  const member = `${members}/${encodeURIComponent(id)}`;

  expect(await kit.asServer('PUT', member, { role: 'member' })).toMatchObject({ status: 204 });
  const asServer = await kit.asServer('GET', members);
  expect(asServer.body.items).toEqual([
    { userId: id, avatarUrl: null, ...profile, role: 'member', directRole: 'member' },
  ]);
  const asUser = await kit.as({ sub: id, roomId: 'm', name: 'Jan' }, 'GET', members);
  expect(asUser.body.items[0]).not.toHaveProperty('email');

  expect(await kit.asServer('DELETE', member)).toMatchObject({ status: 204 });
  expect(await kit.asServer('DELETE', member)).toMatchObject({
    status: 404,
    body: { code: 'membership_not_found' },
  });
});

test('the server manages users', async () => {
  const claims = { sub: 'dan', name: 'Dan', roomId: 'users', role: 'member' };
  await kit.as(claims, 'GET', '/v1/me');
  await kit.asServer('PUT', '/v1/users/dan', { name: 'Dan', disabled: true });
  // A profile update without `disabled` must not unblock him.
  await kit.asServer('PUT', '/v1/users/dan', { name: 'Dan' });
  expect(await kit.asServer('GET', '/v1/users/dan')).toMatchObject({ body: { disabled: true } });
  expect(await kit.as(claims, 'GET', '/v1/me')).toMatchObject({
    status: 403,
    body: { code: 'user_disabled' },
  });
  expect(await kit.asServer('DELETE', '/v1/users/dan')).toMatchObject({ status: 204 });
  expect(await kit.asServer('GET', '/v1/users/dan')).toMatchObject({ status: 404 });
  expect(await kit.as(claims, 'GET', '/v1/me')).toMatchObject({ body: { code: 'user_deleted' } });
});

test('spaces are listed page by page and found by external ID', async () => {
  for (const externalId of ['p1', 'p2', 'p3']) {
    await kit.asServer('POST', '/v1/spaces', { name: externalId, externalId });
  }
  expect(await kit.asServer('POST', '/v1/spaces', { name: 'p', externalId: 'p1' })).toMatchObject({
    status: 409,
    body: { code: 'external_id_conflict' },
  });
  const found = await kit.asServer('GET', '/v1/spaces?externalId=p2');
  expect(found.body.items).toHaveLength(1);
  const first = (await kit.asServer('GET', '/v1/spaces?limit=2')).body;
  expect(first.items).toHaveLength(2);
  const second = (await kit.asServer('GET', `/v1/spaces?limit=2&cursor=${first.nextCursor}`)).body;
  expect(second.items[0].id).not.toBe(first.items[1].id);
  expect(await kit.asServer('GET', '/v1/spaces?limit=201')).toMatchObject({ status: 400 });
});

test('an unknown query parameter is refused, so that a misspelled filter is noticed', async () => {
  const { id } = (await kit.asServer('POST', '/v1/spaces', { name: 'Q', externalId: 'q' })).body;
  const refused = { status: 400, body: { code: 'validation_failed' } };
  expect(await kit.asServer('GET', '/v1/spaces?externalID=q')).toMatchObject(refused);
  expect(await kit.asServer('GET', `/v1/rooms/${id}/children?limt=1`)).toMatchObject(refused);
  expect(await kit.asServer('GET', `/v1/rooms/${id}/members?limt=1`)).toMatchObject(refused);
  expect(await kit.as({ roomId: 'q' }, 'GET', '/v1/rooms?limt=1')).toMatchObject(refused);
});

test('a user token cannot call the server routes', async () => {
  const claims = { sub: 'ada', roomId: 'server-only', role: 'admin' };
  const routes = [
    ['POST', '/v1/spaces', { name: 'x' }],
    ['GET', '/v1/spaces'],
    ['PUT', '/v1/users/ada', { name: 'x' }],
    ['GET', '/v1/users/ada'],
    ['DELETE', '/v1/users/ada'],
  ] as const;
  for (const [method, url, body] of routes) {
    expect(await kit.as(claims, method, url, body)).toMatchObject({
      status: 401,
      body: { code: 'credentials_required' },
    });
  }
});

test('the parent of a room is null when the user cannot access it', async () => {
  const space = (await kit.asServer('POST', '/v1/spaces', { name: 'N', externalId: 'n' })).body;
  const children = `/v1/rooms/${space.id}/children`;
  const room = (await kit.asServer('POST', children, { name: 'r', isPrivate: true })).body;
  await kit.asServer('PUT', '/v1/users/guest-n', { name: 'Guest' });
  await kit.asServer('PUT', `/v1/rooms/${room.id}/members/guest-n`, { role: 'viewer' });
  const claims = { sub: 'guest-n', roomId: 'n' };
  const hidden = { id: room.id, parentId: null, spaceId: space.id };
  expect((await kit.as(claims, 'GET', `/v1/rooms/${room.id}`)).body).toMatchObject(hidden);
  expect((await kit.as(claims, 'GET', '/v1/rooms')).body.items).toMatchObject([hidden]);
  expect((await kit.asServer('GET', `/v1/rooms/${room.id}`)).body.parentId).toBe(space.id);
});

test('OpenAPI describes every route, its credentials and errors', () => {
  const document = kit.app.swagger() as unknown as {
    paths: Record<
      string,
      Record<string, { operationId: string; security: unknown; responses: object }>
    >;
    components: { schemas: Record<string, object> };
  };
  expect(Object.keys(document.paths)).not.toContain('/health/live');
  expect(document.paths['/v1/spaces']?.post?.security).toEqual([{ serverKey: [] }]);
  expect(document.paths['/v1/me']?.get?.security).toEqual([{ userToken: [] }]);
  expect(document.paths['/v1/rooms/{id}']?.delete?.responses).toHaveProperty('default');
  // No unused `…Input` copies.
  expect(Object.keys(document.components.schemas).sort()).toEqual([
    'Member',
    'Problem',
    'Room',
    'User',
  ]);
  expect(JSON.stringify(document)).toContain('#/components/schemas/Room');
  // Requests refuse unknown fields; clients must accept new ones in responses.
  expect(document.components.schemas.Room).not.toHaveProperty('additionalProperties');
  expect(document.paths['/v1/rooms/{id}']?.patch).toMatchObject({
    requestBody: { content: { 'application/json': { schema: { additionalProperties: false } } } },
  });
});
