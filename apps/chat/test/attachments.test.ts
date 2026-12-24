import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

const file = { type: 'drive.file', id: 'f1' };
const invoice = { type: 'acme.invoice', id: 'b/7' };
const problem = (status: number, code: string) => ({ status, body: { code } });

test('attachments are kept in order, replaced by an edit and erased by a deletion', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'viewer' });
  const [ada, ben] = [as('ada'), as('ben')];
  const url = `/v1/rooms/${room}/messages`;
  const attachments = [invoice, file];
  const sent = await ada('POST', url, { text: 'Look', attachments });
  expect(sent).toMatchObject({ status: 201, body: { attachments } });
  const { id } = sent.body;
  const message = `/v1/messages/${id}`;

  /** What every route that returns the message says about its attachments. */
  const seen = async () => [
    (await ben('GET', message)).body.attachments,
    (await ben('GET', `/v1/messages?ids=${id}`)).body.items[0].attachments,
    (await ben('GET', url)).body.items[0].attachments,
    (await ben('GET', `${url}?changedAfter=0`)).body.items[0].attachments,
  ];
  expect(await seen()).toEqual(Array(4).fill(attachments));

  expect((await ada('PATCH', message, { text: 'New' })).body).toMatchObject({ attachments });
  const edited = await ada('PATCH', message, { attachments: [file] });
  expect(edited.body).toMatchObject({ text: 'New', attachments: [file], changeNumber: 3 });
  expect(await seen()).toEqual(Array(4).fill([file]));

  // Someone else can neither add nor remove them.
  expect(await ben('PATCH', message, { attachments: [] })).toMatchObject(
    problem(403, 'not_message_author'),
  );
  await ada('DELETE', message);
  expect(await seen()).toEqual(Array(4).fill([]));
  const { rows } = await chat.db.execute(
    sql`select from messages where id = ${id} and messages::text like '%drive.file%'`,
  );
  expect(rows).toEqual([]);
  expect(await ada('PATCH', message, { attachments: [file] })).toMatchObject(
    problem(409, 'message_deleted'),
  );
});

test('attachments left by a deletion of an older version are hidden, then erased', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const url = `/v1/rooms/${room}/messages`;
  const { id } = (await ada('POST', url, { text: 'x', attachments: [file] })).body;
  const message = `/v1/messages/${id}`;
  // During an update, a replica that does not know the column erases only the rest.
  await chat.db.execute(sql`update messages set text = '', deleted_at = now() where id = ${id}`);
  const before = (await ada('GET', url)).body;
  expect(before.items).toMatchObject([{ attachments: [] }]);
  expect((await ada('GET', message)).body.attachments).toEqual([]);
  expect((await ada('GET', `/v1/messages?ids=${id}`)).body.items[0].attachments).toEqual([]);

  expect(await ada('DELETE', message)).toMatchObject({ status: 204 });
  const { rows } = await chat.db.execute(sql`select attachments from messages where id = ${id}`);
  expect(rows).toEqual([{ attachments: [] }]);
  // Nobody sees a difference, so it is not a change.
  expect((await ada('GET', url)).body).toEqual(before);
});

test('a message without attachments has an empty list', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const sent = await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  expect(sent.body.attachments).toEqual([]);
});

test('the text can be empty only next to attachments or metadata', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const url = `/v1/rooms/${room}/messages`;
  const invalid = problem(400, 'validation_failed');
  expect(await ada('POST', url, {})).toMatchObject(invalid);
  expect(await ada('POST', url, { text: '', attachments: [] })).toMatchObject(invalid);
  const { id } = (await ada('POST', url, { attachments: [file] })).body;
  const edit = (patch: object) => ada('PATCH', `/v1/messages/${id}`, { ...patch });
  const empty = problem(422, 'empty_message');
  expect(await edit({ attachments: [] })).toMatchObject(empty);
  expect(await edit({ text: 'x', attachments: [] })).toMatchObject({ status: 200 });
  expect(await edit({ text: '' })).toMatchObject(empty);
  expect(await edit({ text: '', attachments: [invoice] })).toMatchObject({ status: 200 });
  expect(await edit({ metadata: { a: 1 }, attachments: [] })).toMatchObject({ status: 200 });
  expect(await edit({ metadata: null })).toMatchObject(empty);
});

test('the format is checked, and nothing else', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const send = (attachments: unknown) =>
    ada('POST', `/v1/rooms/${room}/messages`, { text: 'x', attachments });
  for (const attachments of [
    [{ type: 'file', id: '1' }],
    [{ type: 'drive.file' }],
    [file, file],
    [{ ...file, name: 'x' }],
    Array.from({ length: 21 }, (_, id) => ({ type: 'drive.file', id: `${id}` })),
    null,
  ]) {
    expect(await send(attachments)).toMatchObject(problem(400, 'validation_failed'));
  }
  // PostgreSQL cannot store this character.
  expect(await send([{ type: 'acme.x', id: 'a\u0000' }])).toMatchObject(
    problem(400, 'bad_request'),
  );
  expect(await send([{ type: 'no-such.thing', id: randomUUID() }])).toMatchObject({ status: 201 });
});

test('repeating a request returns the first message with its attachments', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const send = (attachments: object[]) =>
    as('ada')('POST', `/v1/rooms/${room}/messages`, { clientId: 'c1', attachments });
  const first = await send([file]);
  expect(await send([file])).toEqual({ status: 200, body: first.body });
  expect(await send([invoice])).toEqual({ status: 200, body: first.body });
});

test('a message in a thread has attachments like any other', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const parent = (await ada('POST', `/v1/rooms/${room}/messages`, { attachments: [file] })).body;
  const thread = (await ada('POST', `/v1/messages/${parent.id}/thread`, { name: 't' })).body;
  const reply = await ada('POST', `/v1/rooms/${thread.id}/messages`, { attachments: [invoice] });
  expect(reply.body.attachments).toEqual([invoice]);
  const { items } = (await ada('GET', `/v1/messages?ids=${reply.body.id},${parent.id}`)).body;
  expect(items).toMatchObject([
    { roomId: thread.id, attachments: [invoice] },
    { threadId: thread.id, attachments: [file] },
  ]);
});

test('messages are loaded by ID, and what cannot be read is left out', async () => {
  const { id: space, room, as } = await chat.space({ ada: 'member', ben: 'member', vic: 'viewer' });
  const elsewhere = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const send = async (who: typeof ada, roomId: string, text: string) =>
    (await who('POST', `/v1/rooms/${roomId}/messages`, { text })).body;
  const closed = await as('ben')('POST', `/v1/rooms/${space}/children`, {
    name: 'x',
    isPrivate: true,
  });
  const hidden = await send(as('ben'), closed.body.id, 'secret');
  const foreign = await send(elsewhere.as('ada'), elsewhere.room, 'elsewhere');
  const [first, second, deleted] = [
    await send(ada, room, '1'),
    await send(ada, room, '2'),
    await send(ada, room, '3'),
  ];
  await ada('DELETE', `/v1/messages/${deleted.id}`);

  const ids = [
    second.id,
    hidden.id,
    foreign.id,
    randomUUID(),
    'not-an-id',
    deleted.id,
    first.id.toUpperCase(),
    second.id,
  ];
  const url = `/v1/messages?ids=${ids.join(',')}`;
  const { status, body } = await as('vic')('GET', url);
  expect(status).toBe(200);
  // As in the history, a deleted message is there without its content.
  expect(body).toEqual({
    items: [
      second,
      { ...deleted, text: '', changeNumber: 4, deletedAt: expect.any(String) },
      first,
    ],
  });
  const all = (await chat.server('GET', url)).body.items;
  expect(all.map((message: { id: string }) => message.id)).toEqual(
    [second, hidden, foreign, deleted, first].map((message) => message.id),
  );
  expect((await ada('GET', `/v1/messages?ids=${hidden.id}`)).body).toEqual({ items: [] });

  // Losing access and deleting the room take effect at once.
  await chat.server('DELETE', `/v1/rooms/${space}/members/vic`);
  expect((await as('vic')('GET', url)).body).toEqual({ items: [] });
  await chat.server('DELETE', `/v1/rooms/${closed.body.id}`);
  expect((await chat.server('GET', `/v1/messages?ids=${hidden.id}`)).body).toEqual({ items: [] });
  for (const query of ['', '?ids=', `?ids=${Array(101).fill(first.id)}`, `?ids=${first.id}&x=1`]) {
    expect(await ada('GET', `/v1/messages${query}`)).toMatchObject(
      problem(400, 'validation_failed'),
    );
  }
});
