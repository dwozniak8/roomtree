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
