import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { lockRoom } from '../src/numbers.js';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

const count = async (table: string, where: string) => {
  const { rows } = await chat.db.execute(
    sql.raw(`select count(*)::int as count from ${table} where ${where}`),
  );
  return rows[0]?.count;
};

test('deleting a room removes its messages and detaches it from its message', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const ada = as('ada');
  const sent = await ada('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  const url = `/v1/messages/${sent.body.id}`;
  const thread = (await ada('POST', `${url}/thread`, { name: 'x' })).body.id;
  await ada('POST', `/v1/rooms/${thread}/messages`, { text: 'x', mentions: ['ben'] });
  await ada('DELETE', `/v1/rooms/${thread}`);
  await chat.handleEvents();
  expect((await ada('GET', url)).body).toMatchObject({ threadId: null, changeNumber: 3 });
  expect(await count('messages', `room_id = '${thread}'`)).toBe(0);
  expect(await count('room_users', `room_id = '${thread}'`)).toBe(0);
  expect(await count('mentions', 'true')).toBe(0);
});

test('deleting a whole branch works, whatever is deleted first', async () => {
  const { id, room, as } = await chat.space({ ada: 'member' });
  const ada = as('ada');
  const sent = await ada('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  const thread = await ada('POST', `/v1/messages/${sent.body.id}/thread`, { name: 'x' });
  await ada('POST', `/v1/rooms/${thread.body.id}/messages`, { text: 'x' });
  await chat.server('DELETE', `/v1/rooms/${id}`);
  await chat.handleEvents();
  expect(await count('messages', `room_id in ('${room}', '${thread.body.id}')`)).toBe(0);
});

test('a message that was on its way when the room was deleted is refused', async () => {
  const { room, as } = await chat.space({ ada: 'member' });
  await chat.server('DELETE', `/v1/rooms/${room}`);
  await chat.handleEvents();
  await expect(chat.db.transaction((tx) => lockRoom(tx, room))).rejects.toMatchObject({
    code: 'room_not_found',
  });
  expect((await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' })).status).toBe(404);
});

test('the messages of a deleted user stay, and mentions of them go', async () => {
  const { room, as } = await chat.space({ ada: 'member', gil: 'member' });
  const url = `/v1/rooms/${room}/messages`;
  const his = (await as('gil')('POST', url, { text: 'mine' })).body.id;
  const hers = (await as('ada')('POST', url, { text: 'hi', mentions: ['gil'] })).body.id;
  await chat.server('DELETE', '/v1/users/gil');
  await chat.handleEvents();
  const ada = as('ada');
  expect((await ada('GET', `/v1/messages/${his}`)).body).toMatchObject({
    text: 'mine',
    authorId: 'gil',
  });
  expect((await ada('GET', `/v1/messages/${hers}`)).body.mentions).toEqual([]);
  expect(await count('room_users', "user_id = 'gil'")).toBe(0);
});

test('nothing of a deleted message is left', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const { id } = (
    await as('ada')('POST', `/v1/rooms/${room}/messages`, {
      text: 'secret',
      metadata: { also: 'secret' },
      mentions: ['ben'],
    })
  ).body;
  await as('ada')('DELETE', `/v1/messages/${id}`);
  expect(await count('messages', "text like '%secret%' or metadata::text like '%secret%'")).toBe(0);
  expect(await count('mentions', `message_id = '${id}'`)).toBe(0);
});

// Core still has the room here, as for a request that checked its access just before the deletion.
test('requests on their way leave nothing behind in a deleted room', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const { id } = (await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: 'x' })).body;
  await chat.db.execute(sql`update room_state set deleted_at = now() where room_id = ${room}`);
  const ben = as('ben');
  for (const response of [
    await ben('PUT', `/v1/rooms/${room}/read`, { number: 1 }),
    await ben('PUT', `/v1/rooms/${room}/follow`),
    await ben('DELETE', `/v1/rooms/${room}/follow`),
  ]) {
    expect(response).toMatchObject({ status: 404, body: { code: 'room_not_found' } });
  }
  expect(await count('room_users', `room_id = '${room}' and user_id = 'ben'`)).toBe(0);
  expect(await as('ada')('PATCH', `/v1/messages/${id}`, { text: 'y' })).toMatchObject({
    status: 404,
    body: { code: 'message_not_found' },
  });
});
