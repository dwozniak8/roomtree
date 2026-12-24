import { createMail } from '@roomtree/sdk/mail';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { deliver, type TestMail, testMail } from './helpers.js';

let mail: TestMail;
beforeAll(async () => {
  mail = await testMail();
});
afterAll(() => mail.close());

test('the SDK lists a mailbox, and loads a message with its images', async () => {
  const space = await mail.space({ ada: 'member' });
  const { id, address } = await mail.assign(space.id, { userId: 'ada' });
  await deliver(
    address,
    [
      'Subject: Logo',
      'Content-Type: multipart/related; boundary=a',
      '',
      '--a',
      'Content-Type: text/html',
      '',
      '<img src="cid:logo 1&amp;2@x">',
      '--a',
      'Content-Type: image/png; name=logo.png',
      'Content-ID: <logo 1&2@x>',
      'Content-Transfer-Encoding: base64',
      '',
      'UE5H',
      '--a--',
      '',
    ].join('\n'),
  );
  const { token } = space.as('ada');
  const ada = createMail({ baseUrl: mail.origin, token });
  const mailboxes = await ada.GET('/v1/mailboxes');
  expect(mailboxes.data?.items).toMatchObject([{ id, address }]);
  const listed = await ada.GET('/v1/mailboxes/{id}/messages', {
    params: { path: { id }, query: { folder: 'INBOX' } },
  });
  const messageId = listed.data?.items[0]?.id ?? '';
  const { data: message } = await ada.GET('/v1/mailboxes/{id}/messages/{messageId}', {
    params: { path: { id, messageId } },
  });
  if (!message) throw new Error('Not found');
  expect((await ada.loadImages(message))?.trim()).toBe('<img src="data:image/png;base64,UE5H" />');
});

test('the SDK sends a message, marks it and deletes it', async () => {
  const space = await mail.space({ ada: 'member' });
  const { id, address } = await mail.assign(space.id, { userId: 'ada' });
  const ada = createMail({ baseUrl: mail.origin, token: space.as('ada').token });
  const { data: sent, error } = await ada.POST('/v1/mailboxes/{id}/messages', {
    params: { path: { id } },
    body: { clientId: 'a-1', to: [{ address }], subject: 'To myself', text: 'Hello' },
  });
  expect(error).toBeUndefined();
  expect(sent).toMatchObject({ state: 'sent', savedToSent: true });
  const found = await ada.GET('/v1/messages', {
    params: { query: { ids: sent?.reference ?? '' } },
  });
  const path = { id, messageId: found.data?.items[0]?.id ?? '' };
  const marked = await ada.PATCH('/v1/mailboxes/{id}/messages/{messageId}', {
    params: { path },
    body: { flagged: true },
  });
  expect(marked.data?.message).toMatchObject({ flagged: true });
  const deleted = await ada.DELETE('/v1/mailboxes/{id}/messages/{messageId}', { params: { path } });
  expect(deleted.response.status).toBe(204);
});
