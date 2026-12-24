import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { encodePosition, encodeReference } from '../src/ids.js';
import { type Call, deliver, outside, plain, type TestMail, testMail } from './helpers.js';

let mail: TestMail;
let space: Awaited<ReturnType<TestMail['space']>>;
let ada: ReturnType<typeof space.as>;
beforeAll(async () => {
  mail = await testMail();
  space = await mail.space({ ada: 'member', bob: 'member' });
  ada = space.as('ada');
});
afterAll(() => mail.close());

const mailbox = () => mail.assign(space.id, { userId: 'ada' });
const query = (values: Record<string, string>) => new URLSearchParams(values).toString();
const list = (url: string, values: Record<string, string> = {}, who: Call = ada) =>
  who('GET', `${url}/messages?${query({ folder: 'INBOX', ...values })}`);
const subjects = (response: { body: { items: { subject: string }[] } }) =>
  response.body.items.map(({ subject }) => subject);
const NOT_FOUND = { status: 404, body: { code: 'message_not_found' } };

test('folders have their role and numbers, and any name', async () => {
  const { url, address } = await mailbox();
  const names = ['Zażółć & ~', 'quo"te\\back', 'a*b%c', '日本', "it's; DROP"];
  await outside(address, async (client) => {
    for (const name of [...names, ['Projects', 'Roomtree']]) await client.mailboxCreate(name);
  });
  await deliver(address, plain('Read'), { flags: ['\\Seen'] });
  await deliver(address, plain('Unread'));
  const { status, body } = await ada('GET', `${url}/folders`);
  expect(status).toBe(200);
  expect(body.items).toContainEqual({
    path: 'INBOX',
    name: 'INBOX',
    role: 'inbox',
    unread: 1,
    total: 2,
  });
  const role = (path: string) =>
    body.items.find((folder: { path: string }) => folder.path === path)?.role;
  expect([role('Sent'), role('Trash'), role('Junk'), role(names[0] ?? '')]).toEqual([
    'sent',
    'trash',
    'junk',
    null,
  ]);
  const nested = body.items.find(({ name }: { name: string }) => name === 'Roomtree');
  for (const folder of [...names, nested.path]) {
    await deliver(address, plain(`In ${folder}`), { folder });
    const listed = await list(url, { folder });
    expect(subjects(listed), folder).toEqual([`In ${folder}`]);
    const [{ id }] = listed.body.items;
    expect((await ada('GET', `${url}/messages/${id}`)).body.subject, folder).toBe(`In ${folder}`);
  }
  for (const folder of ['Nowhere', 'INBOX"', '../ada', '%', '*']) {
    expect(await list(url, { folder }), folder).toMatchObject({
      status: 404,
      body: { code: 'folder_not_found' },
    });
  }
});

test('the list starts with the latest message and has pages', async () => {
  const { url, address } = await mailbox();
  expect(await list(url)).toEqual({ status: 200, body: { items: [], nextCursor: null } });
  for (const name of ['1', '2', '3', '4', '5']) await deliver(address, plain(name));
  const [first, all] = [await list(url, { limit: '2' }), await list(url)];
  expect(subjects(first)).toEqual(['5', '4']);
  expect(subjects(all)).toEqual(['5', '4', '3', '2', '1']);
  expect(all.body.nextCursor).toBeNull();
  // Neither a new message nor a deleted one repeats or skips another.
  await deliver(address, plain('6'));
  await outside(address, async (client) => {
    await client.mailboxOpen('INBOX');
    await client.messageDelete('4', { uid: true });
  });
  const second = await list(url, { limit: '2', cursor: first.body.nextCursor });
  expect(subjects(second)).toEqual(['3', '2']);
  const third = await list(url, { limit: '2', cursor: second.body.nextCursor });
  expect(subjects(third)).toEqual(['1']);
  expect(third.body.nextCursor).toBeNull();

  for (const cursor of ['x', encodePosition({ folder: 'INBOX', uidValidity: '1', uid: 3 })]) {
    expect(await list(url, { cursor })).toMatchObject({
      status: 400,
      body: { code: 'validation_failed', errors: [{ field: 'cursor' }] },
    });
  }
});

test('the list has what a header says, and the state of the message', async () => {
  const { url, address, id } = await mailbox();
  const date = new Date('2026-02-03T04:05:06Z');
  await deliver(address, plain('Hello', 'text', '<a@example.com>'), {
    flags: ['\\Seen', '\\Flagged', '\\Answered'],
    date,
  });
  await deliver(address, 'Subject:\n\nNo header worth the name');
  const { body } = await list(url);
  expect(body.items[1]).toEqual({
    id: expect.any(String),
    mailboxId: id,
    folder: 'INBOX',
    reference: encodeReference(id, '<a@example.com>'),
    subject: 'Hello',
    from: [{ name: 'Bob', address: 'bob@example.com' }],
    to: [{ name: 'Ada', address: 'ada@example.com' }],
    date: '2026-01-01T10:00:00.000Z',
    receivedAt: date.toISOString(),
    size: expect.any(Number),
    read: true,
    flagged: true,
    answered: true,
    incomplete: [],
  });
  expect(body.items[0]).toMatchObject({
    reference: null,
    subject: '',
    from: [],
    date: null,
    read: false,
  });
});

test('searching combines the filters, and nothing in them becomes a command', async () => {
  const { url, address } = await mailbox();
  const old = new Date('2026-01-10T12:00:00Z');
  await deliver(address, plain('Zażółć gęślą jaźń', 'pears'), { date: old, flags: ['\\Seen'] });
  await deliver(address, plain('Other', 'apples').replace('bob@', 'carol@'));
  const found = async (values: Record<string, string>) => subjects(await list(url, values));
  expect(await found({ q: 'pears' })).toEqual(['Zażółć gęślą jaźń']);
  expect(await found({ q: 'zażółć' })).toEqual(['Zażółć gęślą jaźń']);
  expect(await found({ from: 'carol' })).toEqual(['Other']);
  expect(await found({ unread: 'true' })).toEqual(['Other']);
  expect(await found({ unread: 'false' })).toEqual(['Zażółć gęślą jaźń']);
  expect(await found({ since: '2026-01-10', before: '2026-01-11' })).toEqual(['Zażółć gęślą jaźń']);
  expect(await found({ before: '2026-01-10' })).toEqual([]);
  expect(await found({ q: 'pears', from: 'carol' })).toEqual([]);

  for (const q of ['" ALL', '") OR (ALL', '{3}', '\\"', '"" NOT x', '$', '%*', '(', '~{1+}']) {
    expect(await list(url, { q }), q).toMatchObject({ status: 200, body: { items: [] } });
    expect(await list(url, { from: q }), q).toMatchObject({ status: 200, body: { items: [] } });
  }
  for (const q of ['a\r\nA1 LOGOUT', 'a\nb', 'a\0b', '']) {
    expect(await list(url, { q }), q).toMatchObject({ status: 400 });
    expect(await list(url, { folder: q }), q).toMatchObject({ status: 400 });
  }
  for (const wrong of [{ since: '10-Jan-2026' }, { unread: '1' }, { limit: '201' }, { x: 'y' }]) {
    expect((await list(url, wrong as Record<string, string>)).status).toBe(400);
  }
  expect(await found({ q: 'pears' })).toEqual(['Zażółć gęślą jaźń']);
});

const MIXED = `From: =?utf-8?q?=C5=81ukasz?= <lukasz@example.com>
To: Team: ada@example.com, bob@example.com;
Cc: carol@example.com
Reply-To: office@example.com
Subject: Report
Message-ID: <report@example.com>
MIME-Version: 1.0
Content-Type: multipart/mixed; boundary=outer

--outer
Content-Type: multipart/related; boundary=related

--related
Content-Type: multipart/alternative; boundary=inner

--inner
Content-Type: text/plain; charset=iso-8859-2
Content-Transfer-Encoding: quoted-printable

Za=BF=F3=B3=E6
--inner
Content-Type: text/html; charset=utf-8
Content-Transfer-Encoding: base64

${Buffer.from('<p>Zażółć <img src="cid:logo@x"><img src="https://evil.test/a.png"></p><script>alert(1)</script>').toString('base64')}
--inner--

--related
Content-Type: image/png; name=logo.png
Content-ID: <logo@x>
Content-Disposition: inline; filename=logo.png
Content-Transfer-Encoding: base64

${Buffer.from('PNG').toString('base64')}
--related--

--outer
Content-Type: application/pdf
Content-Disposition: attachment; filename*=utf-8''raport%20za%C5%BC%C3%B3%C5%82%C4%87.pdf
Content-Transfer-Encoding: base64

${Buffer.alloc(3000, 'pdf').toString('base64').replace(/.{76}/g, '$&\n')}
--outer
Content-Type: text/html
Content-Disposition: attachment; filename="../../e\u202Ecod.html"

<script>alert(1)</script>
--outer
Content-Type: message/rfc822

Subject: Inside

forwarded
--outer--
`;

test('a message has its text, cleaned HTML and attachments, and stays unread', async () => {
  const { url, address } = await mailbox();
  await deliver(address, MIXED);
  const [{ id }] = (await list(url)).body.items;
  const { status, body } = await ada('GET', `${url}/messages/${id}`);
  expect(status).toBe(200);
  expect(body).toMatchObject({
    id,
    subject: 'Report',
    from: [{ name: 'Łukasz', address: 'lukasz@example.com' }],
    to: [{ address: 'ada@example.com' }, { address: 'bob@example.com' }],
    cc: [{ address: 'carol@example.com' }],
    bcc: [],
    replyTo: [{ address: 'office@example.com' }],
    hasRemoteImages: true,
    read: false,
  });
  expect(body.text.trim()).toBe('Zażółć');
  expect(body.html.trim()).toBe('<p>Zażółć <img src="cid:logo@x" /></p>');
  expect(body.attachments).toEqual([
    { id: '1.2', name: 'logo.png', type: 'image/png', size: 2, contentId: 'logo@x' },
    {
      id: '2',
      name: 'raport zażółć.pdf',
      type: 'application/pdf',
      size: expect.any(Number),
      contentId: null,
    },
    { id: '3', name: '.._.._ecod.html', type: 'text/html', size: 25, contentId: null },
    {
      id: '4',
      name: 'message.eml',
      type: 'message/rfc822',
      size: expect.any(Number),
      contentId: null,
    },
  ]);
  expect(Math.abs(body.attachments[1].size - 3000)).toBeLessThan(60);
  const shown = await ada('GET', `${url}/messages/${id}?remoteImages=true`);
  expect(shown.body.html).toContain('src="https://evil.test/a.png"');
  expect((await list(url)).body.items[0].read).toBe(false);
});

test('attachments are downloads, whatever they are', async () => {
  const { url, address } = await mailbox();
  await deliver(address, MIXED);
  const [{ id }] = (await list(url)).body.items;
  const load = async (part: string) => {
    const response = await ada.raw(`${url}/messages/${id}/attachments/${part}`);
    return { response, content: Buffer.from(await response.arrayBuffer()) };
  };
  const pdf = await load('2');
  expect(pdf.content.equals(Buffer.alloc(3000, 'pdf'))).toBe(true);
  expect(Object.fromEntries(pdf.response.headers)).toMatchObject({
    'content-type': 'application/octet-stream',
    'content-disposition': expect.stringMatching(/^attachment; .*za%C5%BC/),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cache-control': 'private, no-store',
  });
  const page = await load('3');
  expect(page.response.headers.get('content-type')).toBe('application/octet-stream');
  expect(page.response.headers.get('content-disposition')).toMatch(/^attachment; /);
  expect((await load('4')).content.toString()).toContain('Subject: Inside');
  // The text of the message is not an attachment, and neither is anything the server might accept.
  for (const part of ['1', '1.1.1', '9', '0', 'HEADER', 'TEXT', '2.MIME', '2]', '2 BODY[]', '-1']) {
    const { response, content } = await load(encodeURIComponent(part));
    expect(response.status, part).toBe(404);
    expect(JSON.parse(content.toString()).code, part).toBe('attachment_not_found');
  }
});

test('an ID opens only its own message, until the folder is numbered anew', async () => {
  const { url, address } = await mailbox();
  await deliver(address, plain('First'), { folder: 'Work' });
  const [{ id }] = (await list(url, { folder: 'Work' })).body.items;
  expect((await ada('GET', `${url}/messages/${id}`)).body.subject).toBe('First');
  const forged = (position: object) =>
    encodePosition({ folder: 'Work', uidValidity: '1', uid: 1, ...position });
  for (const wrong of [
    'x',
    '%00',
    `${id}x!`.repeat(20),
    forged({}),
    forged({ folder: 'Nowhere' }),
    forged({ folder: 'a\r\nb' }),
  ]) {
    expect(await ada('GET', `${url}/messages/${encodeURIComponent(wrong)}`), wrong).toMatchObject(
      NOT_FOUND,
    );
  }
  await outside(address, async (client) => {
    await client.mailboxOpen('INBOX');
    await client.mailboxDelete('Work');
  });
  expect(await ada('GET', `${url}/messages/${id}`)).toMatchObject(NOT_FOUND);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  // Another message now has the same folder and number.
  await deliver(address, plain('Second'), { folder: 'Work' });
  expect(await ada('GET', `${url}/messages/${id}`)).toMatchObject(NOT_FOUND);
  expect(await ada('GET', `${url}/messages/${id}/attachments/2`)).toMatchObject(NOT_FOUND);
});

test('a reference finds a message after it was moved, and only for its readers', async () => {
  const [own, shared] = [await mailbox(), await mail.assign(space.id, { roomId: space.room })];
  await deliver(own.address, plain('Contract', '', '<contract@example.com>'), {
    date: new Date('2026-01-01T00:00:00Z'),
  });
  await deliver(own.address, plain('Unrelated'));
  await deliver(shared.address, plain('Order', '', '<order@example.com>'));
  const [, { reference, id }] = (await list(own.url)).body.items;
  const [{ reference: order }] = (await list(shared.url)).body.items;
  const find = async (ids: string[], who: Call = ada) => {
    const { status, body } = await who('GET', `/v1/messages?${query({ ids: ids.join(',') })}`);
    expect(status).toBe(200);
    return body;
  };
  expect(subjects({ body: await find([reference, order]) }).toSorted()).toEqual([
    'Contract',
    'Order',
  ]);
  for (const folder of ['Archive', 'Trash', 'Zażółć']) {
    await outside(own.address, async (client) => {
      if (folder !== 'Trash') await client.mailboxCreate(folder);
      for (const { path } of await client.list()) {
        await client.mailboxOpen(path);
        const uids = await client.search({ subject: 'Contract' }, { uid: true });
        if (uids && uids.length > 0 && path !== folder) {
          await client.messageMove(uids, folder, { uid: true });
        }
      }
    });
    const { items } = await find([reference]);
    expect(items, folder).toMatchObject([{ subject: 'Contract', folder, reference }]);
    expect(items[0].id).not.toBe(id);
    expect((await ada('GET', `${own.url}/messages/${items[0].id}`)).body.subject).toBe('Contract');
  }
  // A stranger who knows the ID of a message cannot take its place.
  await deliver(own.address, plain('Forged', '', '<contract@example.com>'));
  expect(subjects({ body: await find([reference]) })).toEqual(['Contract']);

  expect(subjects({ body: await find([reference, order], space.as('bob')) })).toEqual(['Order']);
  const nothing = { items: [], unavailable: [] };
  expect(
    await find(['x', reference.slice(0, 30), encodeReference(randomUUID(), '<a@b>') ?? '']),
  ).toEqual(nothing);
  expect(await find([encodeReference(own.id, '<gone@example.com>') ?? ''])).toEqual(nothing);
  const all = await ada('GET', `/v1/messages?ids=${Array(101).fill('x').join(',')}`);
  expect(all.status).toBe(400);
});

test('many copies of one message do not hide the others', async () => {
  const { url, address, id } = await mailbox();
  await outside(address, async (client) => {
    for (let index = 0; index < 220; index += 1) {
      await client.append('INBOX', plain(`Copy ${index}`, '', '<copy@example.com>'));
    }
    await client.append('INBOX', plain('Wanted', '', '<wanted@example.com>'));
  });
  const ids = ['<copy@example.com>', '<wanted@example.com>'].map((it) => encodeReference(id, it));
  const found = await ada('GET', `/v1/messages?ids=${ids.join(',')}`);
  expect(subjects(found)).toEqual(['Copy 0', 'Wanted']);
  expect((await list(url)).body.items).toHaveLength(50);
});

test('one mailbox that cannot be read does not hide the messages of the others', async () => {
  const [good, broken] = [await mailbox(), await mailbox()];
  await deliver(good.address, plain('Here', '', '<here@example.com>'));
  const { sql } = await import('drizzle-orm');
  await mail.db.execute(sql`update mailboxes set password = 'x' where id = ${broken.id}`);
  const [here, lost] = [
    encodeReference(good.id, '<here@example.com>'),
    encodeReference(broken.id, '<lost@example.com>'),
  ];
  const { body } = await ada('GET', `/v1/messages?ids=${here},${lost}`);
  expect(body).toMatchObject({ items: [{ subject: 'Here' }], unavailable: [lost] });
});
