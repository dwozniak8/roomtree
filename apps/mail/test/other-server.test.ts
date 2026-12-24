import { ImapFlow } from 'imapflow';
import { afterAll, beforeAll, expect, inject, test, vi } from 'vitest';
import { plain, type TestMail, testMail } from './helpers.js';

// Another product, so that the service does not depend on the habits of one.
const other = inject('otherMail');
let mail: TestMail;
beforeAll(async () => {
  mail = await testMail({
    env: {
      IMAP_HOST: other.host,
      IMAP_PORT: String(other.port),
      MAIL_TLS: 'off',
      SMTP_HOST: other.host,
      SMTP_PORT: String(other.smtpPort),
    },
  });
});
afterAll(() => mail.close());

test('mail is read in the same way from another server', async () => {
  const client = new ImapFlow({
    host: other.host,
    port: other.port,
    secure: false,
    doSTARTTLS: false,
    auth: { user: other.username, pass: other.password },
    logger: false,
  });
  await client.connect();
  const put = (folder: string, message: string) =>
    client.append(folder, message.replace(/\n/g, '\r\n'));
  const folder = 'Zażółć & "quoted"';
  await client.mailboxCreate(folder);
  await put('INBOX', plain('First', 'pears', '<first@example.com>'));
  await put('INBOX', plain('Second', 'apples'));
  await put(
    folder,
    [
      'Subject: Attached',
      'Content-Type: multipart/mixed; boundary=a',
      '',
      '--a',
      'Content-Type: text/html',
      '',
      '<p onclick="x()">Hello</p>',
      '--a',
      'Content-Disposition: attachment; filename=a.txt',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('content').toString('base64'),
      '--a--',
      '',
    ].join('\n'),
  );

  const space = await mail.space({ ada: 'member' });
  const ada = space.as('ada');
  const { username, password } = other;
  const refused = { address: username, spaceId: space.id, userId: 'ada', password: 'wrong' };
  expect((await mail.server('POST', '/v1/mailboxes', refused)).body.code).toBe(
    'mailbox_login_failed',
  );
  const created = await mail.server('POST', '/v1/mailboxes', { ...refused, password });
  expect(created.status).toBe(201);
  const url = `/v1/mailboxes/${created.body.id}`;
  const list = async (values: Record<string, string>) =>
    (await ada('GET', `${url}/messages?${new URLSearchParams({ folder: 'INBOX', ...values })}`))
      .body;

  const { items: folders } = (await ada('GET', `${url}/folders`)).body;
  expect(folders).toContainEqual(
    expect.objectContaining({ path: 'INBOX', role: 'inbox', total: 2, unread: 2 }),
  );
  expect(folders).toContainEqual(expect.objectContaining({ path: folder, role: null, total: 1 }));

  const page = await list({ limit: '1' });
  expect(page.items).toMatchObject([{ subject: 'Second', read: false }]);
  const next = await list({ limit: '1', cursor: page.nextCursor });
  expect(next).toMatchObject({ items: [{ subject: 'First' }], nextCursor: null });
  // It builds its index for searching in the background.
  await vi.waitFor(
    async () => expect((await list({ q: 'pears' })).items).toMatchObject([{ subject: 'First' }]),
    { timeout: 20_000, interval: 250 },
  );

  const [{ id }] = (await list({ folder })).items;
  const message = (await ada('GET', `${url}/messages/${id}`)).body;
  expect(message.html.trim()).toBe('<p>Hello</p>');
  expect(message.attachments).toMatchObject([{ id: '2', name: 'a.txt' }]);
  const file = await ada.raw(`${url}/messages/${id}/attachments/2`);
  expect(await file.text()).toBe('content');

  const { reference } = next.items[0];
  await client.mailboxOpen('INBOX');
  await client.messageMove({ subject: 'First' }, folder);
  await client.logout();
  await vi.waitFor(
    async () =>
      expect((await ada('GET', `/v1/messages?ids=${reference}`)).body).toMatchObject({
        items: [{ subject: 'First', folder }],
        unavailable: [],
      }),
    { timeout: 20_000, interval: 250 },
  );

  // Sending, with a copy, and organising.
  const [question] = (await list({ q: 'apples' })).items;
  const sent = await ada('POST', `${url}/messages`, {
    clientId: 'a',
    to: [{ address: username }],
    subject: 'Answer',
    text: 'Yes',
    answers: question.id,
  });
  expect(sent).toMatchObject({ status: 201, body: { state: 'sent', savedToSent: true } });
  await vi.waitFor(
    async () => {
      const { items } = await list({});
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({ subject: 'Answer', answered: false });
      expect(items[1]).toMatchObject({ subject: 'Second', answered: true });
    },
    { timeout: 20_000, interval: 250 },
  );
  const [answer] = (await list({ limit: '1' })).items;
  const moved = await ada('PATCH', `${url}/messages/${answer.id}`, { read: true, folder });
  expect(moved.body.message).toMatchObject({ subject: 'Answer', folder, read: true });
  expect((await ada('DELETE', `${url}/messages/${moved.body.message.id}`)).status).toBe(204);
  const trash = folders.find(({ role }: { role: string }) => role === 'trash').path;
  const [trashed] = (await list({ folder: trash })).items;
  expect(trashed).toMatchObject({ subject: 'Answer' });
  expect((await ada('DELETE', `${url}/messages/${trashed.id}`)).status).toBe(204);
  expect((await list({ folder: trash })).items).toEqual([]);
}, 60_000);
