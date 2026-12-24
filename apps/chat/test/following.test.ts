import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

type Person = ReturnType<Awaited<ReturnType<TestChat['space']>>['as']>;

/** Unread and mention counts by room. */
async function unread(person: Person): Promise<Record<string, [number, number]>> {
  const { body } = await person('GET', '/v1/unread');
  return Object.fromEntries(
    body.items.map((item: { roomId: string; unreadCount: number; mentionCount: number }) => [
      item.roomId,
      [item.unreadCount, item.mentionCount],
    ]),
  );
}

test('people with an inherited role follow a room once they write in it', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const url = `/v1/rooms/${room}/messages`;
  await ada('POST', url, { text: '1' });
  expect(await unread(ben)).toEqual({});
  await ben('POST', url, { text: '2' });
  await ada('POST', url, { text: '3' });
  expect(await unread(ben)).toEqual({ [room]: [1, 0] });
  // Sending also marks what came before as read.
  expect(await unread(ada)).toEqual({});
});

test('someone added directly follows from that moment, whatever their token does later', async () => {
  const { id, as } = await chat.space({ ada: 'admin', ben: 'viewer' });
  const [ada, ben] = [as('ada'), as('ben')];
  const room = (await ada('POST', `/v1/rooms/${id}/children`, { name: 'x' })).body.id;
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'before' });
  await ada('PUT', `/v1/rooms/${room}/members/ben`, { role: 'viewer' });
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'after' });
  await ada('PUT', `/v1/rooms/${room}/members/ben`, { role: 'member' });
  expect(await unread(ben)).toEqual({ [room]: [1, 0] });
  // A mention keeps what was unread before it.
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'you', mentions: ['ben'] });
  expect(await unread(ben)).toEqual({ [room]: [2, 1] });
});

test('reading moves forward only, and never past the latest message', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  await ben('PUT', `/v1/rooms/${room}/follow`);
  for (const text of ['1', '2', '3']) await ada('POST', `/v1/rooms/${room}/messages`, { text });
  const read = (number: number) => ben('PUT', `/v1/rooms/${room}/read`, { number });
  expect((await read(2)).status).toBe(204);
  expect(await unread(ben)).toEqual({ [room]: [1, 0] });
  await read(1);
  expect(await unread(ben)).toEqual({ [room]: [1, 0] });
  await read(1_000);
  expect(await unread(ben)).toEqual({});
  await ada('POST', `/v1/rooms/${room}/messages`, { text: '4' });
  expect(await unread(ben)).toEqual({ [room]: [1, 0] });
});

test('after someone stops following, only a mention brings the room back', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  const url = `/v1/rooms/${room}/messages`;
  await ben('POST', url, { text: 'hi' });
  expect((await ben('DELETE', `/v1/rooms/${room}/follow`)).status).toBe(204);
  await ben('POST', url, { text: 'still here' });
  await ada('POST', url, { text: 'quiet' });
  expect(await unread(ben)).toEqual({});
  await ada('POST', url, { text: 'hey', mentions: ['ben'] });
  expect(await unread(ben)).toEqual({ [room]: [2, 1] });
});

test('someone who follows a room by hand starts at its latest message', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'old' });
  await ben('PUT', `/v1/rooms/${room}/follow`);
  expect(await unread(ben)).toEqual({});
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'new' });
  expect(await unread(ben)).toEqual({ [room]: [1, 0] });
});

test('an edit does not make a message unread, and a deleted one does not count', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  await ben('PUT', `/v1/rooms/${room}/follow`);
  const url = `/v1/rooms/${room}/messages`;
  const { id } = (await ada('POST', url, { text: '1' })).body;
  await ben('PUT', `/v1/rooms/${room}/read`, { number: 1 });
  await ada('PATCH', `/v1/messages/${id}`, { text: '1b', mentions: ['ben'] });
  expect(await unread(ben)).toEqual({});
  const second = (await ada('POST', url, { text: '2' })).body.id;
  await ada('PATCH', `/v1/messages/${second}`, { mentions: ['ben'] });
  expect(await unread(ben)).toEqual({ [room]: [1, 1] });
  await ada('DELETE', `/v1/messages/${second}`);
  expect(await unread(ben)).toEqual({});
});

test('counting stops at 100, and the list has pages', async () => {
  const { id, room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const ben = as('ben');
  const other = (await as('ada')('POST', `/v1/rooms/${id}/children`, { name: 'x' })).body.id;
  for (const roomId of [room, other]) await ben('PUT', `/v1/rooms/${roomId}/follow`);
  // In groups: a slow computer refuses some of so many at once.
  for (let sent = 0; sent < 101; sent += 10) {
    const answers = await Promise.all(
      Array.from({ length: Math.min(10, 101 - sent) }, () =>
        chat.server('POST', `/v1/rooms/${room}/messages`, { text: 'x' }),
      ),
    );
    expect(new Set(answers.map(({ status }) => status))).toEqual(new Set([201]));
  }
  await as('ada')('POST', `/v1/rooms/${other}/messages`, { text: 'x' });
  expect(await unread(ben)).toEqual({ [room]: [100, 0], [other]: [1, 0] });
  const first = (await ben('GET', '/v1/unread?limit=1')).body;
  const second = (await ben('GET', `/v1/unread?limit=1&cursor=${first.nextCursor}`)).body;
  expect([...first.items, ...second.items].map((item) => item.roomId).sort()).toEqual(
    [room, other].sort(),
  );
  expect(second.nextCursor).toBeNull();
});

test('rooms that became inaccessible, or belong to another space, are left out', async () => {
  const { id, as } = await chat.space({ ada: 'admin', ben: 'member' });
  const elsewhere = await chat.space({ ada: 'member', ben: 'member' });
  const [ada, ben] = [as('ada'), as('ben')];
  await elsewhere.as('ben')('PUT', `/v1/rooms/${elsewhere.room}/follow`);
  await elsewhere.as('ada')('POST', `/v1/rooms/${elsewhere.room}/messages`, { text: 'x' });
  const room = (await ada('POST', `/v1/rooms/${id}/children`, { name: 'x' })).body.id;
  await ben('PUT', `/v1/rooms/${room}/follow`);
  await ada('POST', `/v1/rooms/${room}/messages`, { text: 'x' });
  expect(await unread(ben)).toEqual({ [room]: [1, 0] });
  await ada('PATCH', `/v1/rooms/${room}`, { isPrivate: true });
  expect(await unread(ben)).toEqual({});
  for (const [method, path, body] of [
    ['PUT', 'follow', undefined],
    ['DELETE', 'follow', undefined],
    ['PUT', 'read', { number: 1 }],
  ] as const) {
    const response = await ben(method, `/v1/rooms/${room}/${path}`, body);
    expect(response).toMatchObject({ status: 404, body: { code: 'room_not_found' } });
  }
});

test('a first mention is unread for the mentioned person only', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member', cleo: 'member' });
  const [ada, ben, cleo] = [as('ada'), as('ben'), as('cleo')];
  const url = `/v1/rooms/${room}/messages`;
  await cleo('PUT', `/v1/rooms/${room}/follow`);
  await ada('POST', url, { text: 'before' });
  await ada('POST', url, { text: 'you', mentions: ['ben'] });
  expect(await unread(ben)).toEqual({ [room]: [1, 1] });
  expect(await unread(cleo)).toEqual({ [room]: [2, 0] });
});

test('a mention added by an edit starts following too', async () => {
  const { room, as } = await chat.space({ ada: 'member', ben: 'member' });
  const { id } = (await as('ada')('POST', `/v1/rooms/${room}/messages`, { text: '1' })).body;
  await as('ada')('PATCH', `/v1/messages/${id}`, { mentions: ['ben'] });
  expect(await unread(as('ben'))).toEqual({ [room]: [1, 1] });
});

test('a followed room keeps counting after the direct role is gone', async () => {
  const { id, as } = await chat.space({ ada: 'admin', ben: 'member', cleo: 'member' });
  const ada = as('ada');
  const room = (await ada('POST', `/v1/rooms/${id}/children`, { name: 'x' })).body.id;
  const url = `/v1/rooms/${room}/messages`;
  await ada('POST', url, { text: 'before' });
  for (const sub of ['ben', 'cleo']) {
    await ada('PUT', `/v1/rooms/${room}/members/${sub}`, { role: 'member' });
  }
  await ada('POST', url, { text: 'after' });
  await as('ben')('PUT', `/v1/rooms/${room}/follow`);
  await ada('POST', url, { text: 'you', mentions: ['cleo'] });
  for (const sub of ['ben', 'cleo']) await ada('DELETE', `/v1/rooms/${room}/members/${sub}`);
  await ada('POST', url, { text: 'later' });
  expect(await unread(as('ben'))).toEqual({ [room]: [3, 0] });
  expect(await unread(as('cleo'))).toEqual({ [room]: [3, 1] });
});
