import { type Attachment, createChat, type Message } from '@roomtree/sdk/chat';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { type TestChat, testChat } from './helpers.js';

let chat: TestChat;
beforeAll(async () => {
  chat = await testChat();
});
afterAll(() => chat.close());

test('the SDK sends, lists and loads messages with attachments', async () => {
  const { room, token } = await chat.space({ ada: 'member', ben: 'member' });
  const as = (user: string) => createChat({ baseUrl: chat.baseUrl, token: () => token(user) });
  const [ada, ben] = [as('ada'), as('ben')];
  const attachments: Attachment[] = [{ type: 'drive.file', id: 'f1' }];
  const path = { id: room };

  const sent = await ada.POST('/v1/rooms/{id}/messages', {
    params: { path },
    body: { attachments, mentions: ['ben'], clientId: 'c1' },
  });
  expect(sent.response.status).toBe(201);
  const message = sent.data as Message;
  expect(message.attachments).toEqual(attachments);

  const unread = await ben.GET('/v1/unread');
  expect(unread.data?.items).toMatchObject([{ roomId: room, mentionCount: 1 }]);
  const history = await ben.GET('/v1/rooms/{id}/messages', { params: { path } });
  expect(history.data).toMatchObject({ items: [message], lastNumber: 1 });
  const query = { ids: [message.id, 'missing'].join(',') };
  expect((await ben.GET('/v1/messages', { params: { query } })).data?.items).toEqual([message]);

  const refused = await ben.PATCH('/v1/messages/{id}', {
    params: { path: { id: message.id } },
    body: { text: 'x' },
  });
  expect(refused.error?.code).toBe('not_message_author');
});
