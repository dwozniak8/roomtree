import { randomUUID } from 'node:crypto';
import { recordQueries } from '@roomtree/testing';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

test('a message is sent, read, edited and deleted', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const ada = as('ada');
  const url = `/v1/rooms/${room}/messages`;
  const sent = await ada('POST', url, { text: 'Hi Ben', mentions: ['ben'], metadata: { a: 1 } });
  expect(sent).toMatchObject({
    status: 201,
    body: {
      roomId: room,
      number: 1,
      changeNumber: 1,
      authorId: 'ada',
      clientId: null,
      text: 'Hi Ben',
      mentions: ['ben'],
      metadata: { a: 1 },
      threadId: null,
      editedAt: null,
      deletedAt: null,
    },
  });
  const message = `/v1/messages/${sent.body.id}`;
  expect((await as('ben')('GET', message)).body).toEqual(sent.body);

  const edited = await ada('PATCH', message, { text: 'Hi', mentions: [] });
  expect(edited.body).toEqual({
    ...sent.body,
    text: 'Hi',
    mentions: [],
    changeNumber: 2,
    editedAt: expect.any(String),
  });

  expect((await ada('DELETE', message)).status).toBe(204);
  expect((await ada('DELETE', message)).status).toBe(204);
  const deleted = (await ada('GET', message)).body;
  expect(deleted).toEqual({
    ...edited.body,
    text: '',
    metadata: null,
    changeNumber: 3,
    deletedAt: expect.any(String),
  });
  expect(await ada('PATCH', message, { text: 'Back' })).toMatchObject({
    status: 409,
    body: { code: 'message_deleted' },
  });
});

test('roles decide who writes, edits and deletes', async () => {
  const { room, as } = await chat.space({
    ada: 'member',
    ben: 'member',
    cleo: 'admin',
    vic: 'viewer',
  });
  const url = `/v1/rooms/${room}/messages`;
  const code = async (response: Promise<{ body: { code?: string } | undefined }>) =>
    (await response).body?.code;
  expect(await code(as('vic')('POST', url, { text: 'x' }))).toBe('insufficient_role');
  const { id } = (await as('ada')('POST', url, { text: 'x' })).body;
  const message = `/v1/messages/${id}`;
  expect(await code(as('ben')('PATCH', message, { text: 'y' }))).toBe('not_message_author');
  expect(await code(as('ben')('DELETE', message))).toBe('not_message_author');
  expect(await code(as('cleo')('PATCH', message, { text: 'y' }))).toBe('not_message_author');
  await chat.server('PUT', `/v1/rooms/${room}/members/vic`, { role: 'viewer' });
  expect((await as('cleo')('DELETE', message)).status).toBe(204);
});

test('an author who became a viewer can no longer change their messages', async () => {
  const { id, room, as } = await chat.space({ ada: 'member' });
  const sent = await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  await chat.server('PUT', `/v1/rooms/${id}/members/ada`, { role: 'viewer' });
  const message = `/v1/messages/${sent.body.id}`;
  for (const response of [
    await as('ada')('PATCH', message, { text: 'y' }),
    await as('ada')('DELETE', message),
  ]) {
    expect(response).toMatchObject({ status: 403, body: { code: 'insufficient_role' } });
  }
});

test('a hidden message takes the same queries as a missing one', async () => {
  const { id: space, as } = await chat.space({ ada: 'member', bob: 'admin' });
  const body = { name: 'Closed', isPrivate: true };
  const closed = (await as('bob')('POST', `/v1/rooms/${space}/children`, body)).body.id;
  const { id } = (await as('bob')('POST', `/v1/rooms/${closed}/messages`, { text: 'x' })).body;
  for (const url of ['/v1/messages/', '/v1/messages?ids=']) {
    const load = (one: string) =>
      recordQueries({ core: chat.core, chat: chat.db }, () => as('ada')('GET', `${url}${one}`));
    const [hidden, missing] = [await load(id), await load(randomUUID())];
    // An answer that comes sooner would tell which of them exists.
    expect(hidden.map(({ text }) => text)).toEqual(missing.map(({ text }) => text));
    // Its content is not even read, because that takes longer than finding nothing.
    expect(JSON.stringify(hidden)).not.toContain('attachments');
  }
});

test('a hidden message looks like a missing one', async () => {
  const { id, as } = await chat.space({ ada: 'member', ben: 'member' });
  const other = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const closed = await ada('POST', `/v1/rooms/${id}/children`, { name: 'x', isPrivate: true });
  const hidden = await ada('POST', `/v1/rooms/${closed.body.id}/messages`, { text: 'secret' });
  const elsewhere = await other.as('ada')('POST', `/v1/rooms/${other.room}/messages`, {
    text: 'x',
  });
  const ben = as('ben');
  const ids = [hidden.body.id, elsewhere.body.id, randomUUID(), 'not-an-id'];
  for (const [method, path, body] of [
    ['GET', '', undefined],
    ['PATCH', '', { text: 'y' }],
    ['DELETE', '', undefined],
    ['POST', '/thread', { name: 'y' }],
  ] as const) {
    for (const messageId of ids) {
      const response = await ben(method, `/v1/messages/${messageId}${path}`, body);
      expect(response).toMatchObject({ status: 404, body: { code: 'message_not_found' } });
    }
  }
  expect(await ben('GET', `/v1/rooms/${closed.body.id}/messages`)).toMatchObject({
    status: 404,
    body: { code: 'room_not_found' },
  });
});

test('sending the same clientId again returns the first message', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const url = `/v1/rooms/${room}/messages`;
  const body = { text: 'once', clientId: 'c1' };
  const responses = await Promise.all([1, 2, 3, 4].map(() => as('ada')('POST', url, body)));
  expect(responses.map(({ status }) => status).sort()).toEqual([200, 200, 200, 201]);
  expect(new Set(responses.map((response) => response.body.id)).size).toBe(1);
  expect(await as('ben')('POST', url, body)).toMatchObject({ status: 201, body: { number: 2 } });
  expect(await chat.server('POST', url, body)).toMatchObject({ status: 201, body: { number: 3 } });
  expect(await chat.server('POST', url, body)).toMatchObject({ status: 200, body: { number: 3 } });
});

test('repeating a request works even if a new message would be refused now', async () => {
  const { id, room, as } = await chat.space({ ada: 'member', ben: 'member', dan: 'member' });
  const url = `/v1/rooms/${room}/messages`;
  const body = { text: 'x', mentions: ['ben'], clientId: 'c1' };
  const byAda = await as('ada')('POST', url, body);
  const byDan = await chat.server('POST', url, { ...body, authorId: 'dan' });
  await chat.server('DELETE', `/v1/rooms/${id}/members/ben`);
  await chat.server('DELETE', '/v1/users/dan');
  expect(await as('ada')('POST', url, body)).toMatchObject({
    status: 200,
    body: { id: byAda.body.id },
  });
  expect(await chat.server('POST', url, { ...body, authorId: 'dan' })).toMatchObject({
    status: 200,
    body: { id: byDan.body.id },
  });
});

test('content is limited', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const ada = as('ada');
  const url = `/v1/rooms/${room}/messages`;
  for (const body of [
    {},
    { text: '' },
    { text: 'x'.repeat(10_001) },
    { text: 'x', mentions: ['ben', 'ben'] },
    { text: 'x', mention: ['ben'] },
  ]) {
    expect(await ada('POST', url, body)).toMatchObject({ body: { code: 'validation_failed' } });
  }
  expect(await ada('POST', url, { metadata: { a: 'x'.repeat(17_000) } })).toMatchObject({
    status: 422,
    body: { code: 'metadata_too_large' },
  });
  const card = await ada('POST', url, { metadata: { card: 1 } });
  expect(card).toMatchObject({ status: 201, body: { text: '' } });
  const message = `/v1/messages/${card.body.id}`;
  expect(await ada('PATCH', message, { metadata: null })).toMatchObject({
    status: 422,
    body: { code: 'empty_message' },
  });
  expect(await ada('PATCH', message, {})).toMatchObject({ status: 400 });
});

test('only people who can read the room are mentioned', async () => {
  const { id, as } = await chat.space({ ada: 'member', ben: 'member', cleo: 'member' });
  const ada = as('ada');
  const closed = await ada('POST', `/v1/rooms/${id}/children`, {
    name: 'x',
    isPrivate: true,
    members: [{ userId: 'ben', role: 'member' }],
  });
  const url = `/v1/rooms/${closed.body.id}/messages`;
  for (const mentioned of ['cleo', 'nobody']) {
    expect(await ada('POST', url, { text: 'x', mentions: [mentioned] })).toMatchObject({
      status: 422,
      body: { code: 'mention_without_access' },
    });
  }
  const sent = await ada('POST', url, { text: 'x', mentions: ['ben'] });
  await chat.server('DELETE', `/v1/rooms/${closed.body.id}/members/ben`);
  // An earlier mention does not get in the way of a later edit.
  const edited = await ada('PATCH', `/v1/messages/${sent.body.id}`, {
    text: 'y',
    mentions: ['ada', 'ben'],
  });
  expect(edited).toMatchObject({ status: 200, body: { mentions: ['ada', 'ben'] } });
});

test('the server writes as a person or as the system, and edits anything', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const url = `/v1/rooms/${room}/messages`;
  expect(await as('ada')('POST', url, { text: 'x', authorId: 'ada' })).toMatchObject({
    status: 403,
    body: { code: 'author_not_allowed' },
  });
  expect((await chat.server('POST', url, { text: 'x' })).body.authorId).toBeNull();
  expect(await chat.server('POST', url, { text: 'x', authorId: 'nobody' })).toMatchObject({
    status: 404,
    body: { code: 'user_not_found' },
  });
  const sent = await chat.server('POST', url, { text: 'x', authorId: 'ada' });
  expect(sent.body.authorId).toBe('ada');
  const edited = await chat.server('PATCH', `/v1/messages/${sent.body.id}`, { text: 'y' });
  expect(edited.body.text).toBe('y');
});

test('history goes back page by page, and changes go forward', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const url = `/v1/rooms/${room}/messages`;
  expect((await ada('GET', url)).body).toEqual({ items: [], nextCursor: null, lastNumber: 0 });
  const ids: string[] = [];
  for (const text of ['1', '2', '3']) ids.push((await ada('POST', url, { text })).body.id);
  const texts = (body: { items: { text: string }[] }) => body.items.map((item) => item.text);

  const first = (await ada('GET', `${url}?limit=2`)).body;
  expect([texts(first), first.lastNumber]).toEqual([['3', '2'], 3]);
  const second = (await ada('GET', `${url}?limit=2&cursor=${first.nextCursor}`)).body;
  expect([texts(second), second.nextCursor]).toEqual([['1'], null]);
  expect((await ada('GET', `${url}?cursor=0`)).body.items).toEqual([]);

  await ada('PATCH', `/v1/messages/${ids[0]}`, { text: '1b' });
  await ada('PATCH', `/v1/messages/${ids[0]}`, { text: '1c' });
  await ada('DELETE', `/v1/messages/${ids[1]}`);
  const changes = (await ada('GET', `${url}?changedAfter=3&limit=1`)).body;
  expect([texts(changes), changes.lastNumber]).toEqual([['1c'], 6]);
  const rest = (await ada('GET', `${url}?changedAfter=${changes.nextCursor}`)).body;
  expect([texts(rest), rest.nextCursor]).toEqual([[''], null]);
  expect(await ada('GET', `${url}?changedAfter=1&cursor=1`)).toMatchObject({ status: 400 });
  expect(await ada('GET', `${url}?changedafter=1`)).toMatchObject({ status: 400 });
});

test('numbers have no gaps when many people write at once', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const url = `/v1/rooms/${room}/messages`;
  const first = (await as('ada')('POST', url, { text: 'x' })).body.id;
  const write = (i: number) =>
    i % 3
      ? as(i % 2 ? 'ada' : 'ben')('POST', url, { text: 'x', mentions: ['ada', 'ben'] })
      : as('ada')('PATCH', `/v1/messages/${first}`, { text: String(i) });
  // In groups: a slow computer refuses some of so many at once.
  for (const start of [0, 10, 20]) {
    const group = Array.from({ length: 10 }, (_, i) => start + i);
    const answers = await Promise.all(group.map(write));
    expect(answers.map(({ status }) => status)).toEqual(group.map((i) => (i % 3 ? 201 : 200)));
  }
  const { items, lastNumber } = (await as('ada')('GET', `${url}?limit=200`)).body;
  expect(lastNumber).toBe(31);
  expect(items).toHaveLength(21);
  // The first message holds the number of its latest edit; the edits took all the others.
  const numbers = new Set(items.map((item: { number: number }) => item.number));
  expect(numbers.size).toBe(21);
});

test('a message has one thread', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member', vic: 'viewer' });
  const sent = await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  const url = `/v1/messages/${sent.body.id}`;
  const opened = await Promise.all(
    ['ada', 'ben', 'ada'].map((sub) => as(sub)('POST', `${url}/thread`, { name: 'Replies' })),
  );
  expect(opened.map(({ status }) => status).sort()).toEqual([200, 200, 201]);
  const [thread] = opened;
  expect(thread?.body).toMatchObject({ type: 'thread', parentId: room, name: 'Replies' });
  expect((await as('ada')('GET', url)).body).toMatchObject({
    threadId: thread?.body.id,
    changeNumber: 2,
  });
  expect(await as('vic')('POST', `${url}/thread`, { name: 'x' })).toMatchObject({
    status: 403,
    body: { code: 'insufficient_role' },
  });
  const children = await as('ada')('GET', `/v1/rooms/${room}/children`);
  expect(children.body.items).toHaveLength(1);

  await as('ada')('DELETE', url);
  expect((await as('ada')('GET', url)).body.threadId).toBe(thread?.body.id);
  expect((await as('ben')('POST', `${url}/thread`, { name: 'x' })).status).toBe(200);
});

test('a deleted message gets no new thread', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const sent = await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  await as('ada')('DELETE', `/v1/messages/${sent.body.id}`);
  const thread = await as('ada')('POST', `/v1/messages/${sent.body.id}/thread`, { name: 'x' });
  expect(thread).toMatchObject({ status: 409, body: { code: 'message_deleted' } });
});

test('lastNumber never covers a change that the response lacks', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const url = `/v1/rooms/${room}/messages`;
  const { id } = (await as('ada')('POST', url, { text: '1' })).body;
  let response: ReturnType<ReturnType<typeof as>> | undefined;
  await chat.db.transaction(async (tx) => {
    // The request can read messages now, but has to wait for the number of the room.
    await tx.execute(sql`lock table room_state in access exclusive mode`);
    response = as('ada')('GET', `${url}?changedAfter=1`);
    await vi.waitFor(async () => {
      const waiting = await tx.execute(sql`select 1 from pg_locks where not granted`);
      expect(waiting.rowCount).toBe(1);
    });
    await tx.execute(sql`update room_state set last_number = 2 where room_id = ${room}`);
    await tx.execute(sql`update messages set text = '2', change_number = 2 where id = ${id}`);
  });
  expect((await response)?.body).toMatchObject({ lastNumber: 2, items: [{ text: '2' }] });
});
