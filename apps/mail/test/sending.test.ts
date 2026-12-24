import { randomBytes, randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import PostalMime from 'postal-mime';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { readAttachment } from '../src/messages.js';
import { mailboxes, sends } from '../src/schema.js';
import { fakeSmtp, type SmtpBehaviour, type SmtpCommand } from './fake-smtp.js';
import {
  type Call,
  changeClients,
  deliver,
  outside,
  plain,
  sources,
  type TestMail,
  type TestOptions,
  testMail,
} from './helpers.js';

type Space = Awaited<ReturnType<TestMail['space']>>;

let mail: TestMail;
let space: Space;
let ada: Call;
beforeAll(async () => {
  mail = await testMail();
  space = await mail.space({ ada: 'member', bob: 'viewer', cleo: 'member' });
  ada = space.as('ada');
});
afterAll(() => mail.close());

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** The service with a server for outgoing mail that does what the test wants. */
async function broken(
  behaviour?: SmtpBehaviour,
  options: TestOptions & { extensions?: string[] } = {},
) {
  const server = await fakeSmtp({ behaviour, extensions: options.extensions });
  cleanups.push(server.close);
  const service = await testMail({
    ...options,
    env: { SMTP_HOST: server.host, SMTP_PORT: String(server.port), ...options.env },
    smtp: { tls: 'off', limitMs: 1_000, answerMs: 300, ...options.smtp },
  });
  cleanups.push(service.close);
  const space = await service.space({ ada: 'member', cleo: 'member' });
  const { url, id, address } = await service.assign(space.id, { userId: 'ada' });
  const ada = space.as('ada');
  const send = (body: object = {}) => ada('POST', `${url}/messages`, email(body));
  return { ...service, port: server.port, state: server.state, space, ada, url, id, address, send };
}

const email = (body: object = {}) => ({
  clientId: randomUUID(),
  to: [{ address: 'bob@example.test' }],
  subject: 'Hello',
  text: 'Hi Bob',
  ...body,
});
const personal = (name?: string) =>
  mail.assign(space.id, { userId: 'ada' }, name === undefined ? {} : { name });
const parse = (source: string) => PostalMime.parse(Buffer.from(source, 'latin1'));
const header = (source: string) => source.slice(0, source.indexOf('\r\n\r\n'));
/** Waits until the mail server has delivered this many messages. */
async function delivered(address: string, count = 1) {
  await expect.poll(async () => (await sources(address)).length, { timeout: 15_000 }).toBe(count);
  return (await sources(address)).map(({ text }) => text);
}
const messageIn = async (url: string, who: Call = ada, folder = 'INBOX') =>
  (await who('GET', `${url}/messages?folder=${folder}`)).body.items[0];

test('a message arrives, has a copy in the sent folder, and is sent only once', async () => {
  const from = await personal('Ada Ł.');
  const to = await personal();
  const body = email({
    to: [{ name: 'Zoë, "the" boss', address: to.address }],
    subject: 'Zażółć gęślą',
    text: 'Dzień dobry\n.\n.. Koniec',
    html: '<p>Dzień <b>dobry</b></p>',
  });
  const sent = await ada('POST', `${from.url}/messages`, body);
  expect(sent).toEqual({
    status: 201,
    body: {
      clientId: body.clientId,
      state: 'sent',
      reference: expect.any(String),
      savedToSent: true,
      rejected: [],
    },
  });
  const [source = ''] = await delivered(to.address);
  const received = await parse(source);
  expect(received).toMatchObject({
    from: { name: 'Ada Ł.', address: from.address },
    to: [{ name: 'Zoë, "the" boss', address: to.address }],
    subject: 'Zażółć gęślą',
    html: expect.stringContaining('<p>Dzień <b>dobry</b></p>'),
  });
  expect(received.text?.trim()).toBe(body.text);
  expect(header(source)).toMatch(new RegExp(`^Return-Path: <${from.address}>`, 'm'));
  const [copy] = await sources(from.address, 'Sent');
  expect(copy?.flags).toEqual(['\\Seen']);
  expect((await parse(copy?.text ?? '')).messageId).toBe(received.messageId);

  // The same reference finds the copy, and the message of the other person has its own.
  const found = await ada('GET', `/v1/messages?ids=${sent.body.reference}`);
  expect(found.body.items).toMatchObject([{ folder: 'Sent', subject: 'Zażółć gęślą' }]);

  const again = await ada('POST', `${from.url}/messages`, body);
  expect(again).toEqual({ status: 200, body: sent.body });
  expect(await sources(from.address, 'Sent')).toHaveLength(1);
  expect(await sources(to.address)).toHaveLength(1);
});

test('a real server refuses some recipients, and everyone else gets the message', async () => {
  const from = await personal();
  const to = await personal();
  const send = (...addresses: string[]) =>
    ada('POST', `${from.url}/messages`, email({ to: addresses.map((address) => ({ address })) }));
  const sent = await send('nobody@example.test', to.address, 'bob@example.com');
  expect(sent).toMatchObject({
    status: 201,
    body: {
      state: 'sent',
      rejected: [
        { address: 'nobody@example.test', reason: expect.stringContaining('no such mailbox') },
        { address: 'bob@example.com', reason: expect.stringContaining('Relay access denied') },
      ],
    },
  });
  await delivered(to.address);
  expect(await send('nobody@example.test')).toMatchObject({
    status: 422,
    body: {
      code: 'message_rejected',
      errors: [{ field: 'to', message: expect.stringMatching(/^nobody@example\.test: 554 /) }],
    },
  });
});

test('nobody sees a hidden recipient, except the sender in the copy', async () => {
  const [from, to, cc, bcc] = [
    await personal(),
    await personal(),
    await personal(),
    await personal(),
  ];
  const sent = await ada(
    'POST',
    `${from.url}/messages`,
    email({
      to: [{ address: to.address }],
      cc: [{ address: cc.address }, { address: to.address.toUpperCase() }],
      bcc: [{ name: 'Śecret', address: bcc.address }],
    }),
  );
  expect(sent.status).toBe(201);
  for (const { address } of [to, cc, bcc]) {
    // Also not in what the servers write, such as `Delivered-To`, except for that person.
    const [source = ''] = await delivered(address);
    expect(source).not.toMatch(/^bcc/im);
    if (address !== bcc.address) expect(source).not.toContain(bcc.address);
  }
  expect(await sources(to.address)).toHaveLength(1);
  const copy = await messageIn(from.url, ada, 'Sent');
  const { body } = await ada('GET', `${from.url}/messages/${copy.id}`);
  expect(body.bcc).toEqual([{ name: 'Śecret', address: bcc.address }]);
  expect(body.cc).toHaveLength(2);
});

test('an answer continues the conversation, and the original is marked as answered', async () => {
  const { url, address } = await personal();
  const to = await personal();
  const old = Array.from({ length: 60 }, (_, index) => `<old-${index}@example.com>`);
  await deliver(
    address,
    plain('Question', 'Hi?', '<question@example.com>').replace(
      '\n\n',
      `\nReferences: ${old.join('\n ')}\n <evil\u0001@example.com> <a b@c> nonsense\n\n`,
    ),
  );
  const original = await messageIn(url);
  const body = email({ to: [{ address: to.address }], answers: original.id });
  expect((await ada('POST', `${url}/messages`, body)).status).toBe(201);
  const [source = ''] = await delivered(to.address);
  const { inReplyTo, references = '' } = await parse(source);
  expect(inReplyTo).toBe('<question@example.com>');
  const ids = references.split(/\s+/);
  // The start of the conversation and its latest messages.
  expect(ids[0]).toBe('<old-0@example.com>');
  expect(ids.slice(-2)).toEqual(['<old-59@example.com>', '<question@example.com>']);
  expect(ids.length).toBeLessThanOrEqual(21);
  expect(await messageIn(url)).toMatchObject({ answered: true, read: false });
});

test('nothing in the original adds a header or a recipient to an answer', async () => {
  const { url, address } = await personal();
  const to = await personal();
  const ids = [
    '<a@b>\n\tBcc: eve@example.test',
    '=?utf-8?q?<a@b>=0D=0ABcc:_eve@example.test?=',
    '<a\u0000@b>',
    '<a@b\rBcc: eve@example.test>',
    `<${'a'.repeat(5_000)}@b>`,
    '<a,b@c>, <d@e>',
  ];
  for (const id of ids) await deliver(address, plain('Question', 'Hi?', id));
  const { items } = (await ada('GET', `${url}/messages?folder=INBOX`)).body;
  expect(items).toHaveLength(ids.length);
  for (const { id } of items) {
    const body = email({ to: [{ address: to.address }], answers: id });
    expect((await ada('POST', `${url}/messages`, body)).status).toBe(201);
  }
  const answered: (string | undefined)[] = [];
  for (const source of await delivered(to.address, ids.length)) {
    expect(header(source)).not.toMatch(/^bcc/im);
    const { headers, to: recipients, inReplyTo } = await parse(source);
    answered.push(inReplyTo);
    expect(recipients).toEqual([{ name: '', address: to.address }]);
    expect(headers.filter(({ key }) => key === 'in-reply-to').length).toBeLessThanOrEqual(1);
    for (const line of header(source).split('\r\n')) expect(line.length).toBeLessThan(999);
  }
  // An ID that is not usable is left out instead of repaired.
  for (const id of answered) if (id !== undefined) expect(id).toMatch(/^<[^\s,<>]+@[^\s,<>]+>$/);
});

const PNG = randomBytes(5_000);
const withAttachments = () => {
  const part = (type: string, more: string, content: Buffer | string) =>
    [
      '--x',
      `Content-Type: ${type}`,
      ...(more ? [more] : []),
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from(content).toString('base64').replace(/.{76}/g, '$&\n'),
    ].join('\n');
  return [
    'From: Eve <eve@example.com>',
    'Subject: Files',
    'Message-ID: <files@example.com>',
    'Content-Type: multipart/mixed; boundary=x',
    '',
    part('text/html', '', '<p>See <img src="cid:logo@x"></p>'),
    part('image/png; name=logo.png', 'Content-ID: <logo@x>', PNG),
    part(
      'application/pdf',
      "Content-Disposition: attachment; filename*=utf-8''Za%C5%BC%0D%0ABcc%3A%20eve%40example.test.pdf",
      'A document',
    ),
    '--x',
    'Content-Type: message/rfc822',
    '',
    plain('Inner', 'Bye\n.\nRCPT TO:<eve@example.test>'),
    '--x--',
  ].join('\n');
};

test('a forwarded message brings its attachments along, unchanged', async () => {
  const { url, address } = await personal();
  const to = await personal();
  await deliver(address, withAttachments());
  const { id } = await messageIn(url);
  const html = '<p>Look: <img src="cid:logo@x"></p>';
  const sent = await ada(
    'POST',
    `${url}/messages`,
    email({ to: [{ address: to.address }], text: undefined, html, forwards: id }),
  );
  expect(sent.status).toBe(201);
  const [source = ''] = await delivered(to.address);
  expect(header(source)).not.toMatch(/^bcc|^in-reply-to/im);
  const received = await parse(source);
  expect(received.html).toContain('<img src="cid:logo@x" />');
  const byName = Object.fromEntries(
    received.attachments.map((item) => [item.filename, item] as const),
  );
  expect(Object.keys(byName).sort()).toEqual([
    'ZażBcc: eve@example.test.pdf',
    'logo.png',
    'message.eml',
  ]);
  const content = (name: string) => Buffer.from(byName[name]?.content as ArrayBuffer);
  expect(content('logo.png').equals(PNG)).toBe(true);
  expect(byName['logo.png']).toMatchObject({ contentId: '<logo@x>', mimeType: 'image/png' });
  expect(content('ZażBcc: eve@example.test.pdf').toString()).toBe('A document');
  expect(content('message.eml').toString()).toContain('RCPT TO:<eve@example.test>');
  // As a `message/rfc822`, it could not be encoded.
  expect(byName['message.eml']?.mimeType).toBe('application/octet-stream');
  expect(await messageIn(url)).toMatchObject({ answered: false });
});

test('a forwarded image that the text does not show is an ordinary attachment', async () => {
  const service = await broken();
  await deliver(service.address, withAttachments());
  const { id } = await messageIn(service.url, service.ada);
  expect((await service.send({ forwards: id, html: '<p>Look</p>' })).status).toBe(201);
  const { attachments } = await parse(service.state.received[0]?.text ?? '');
  const logo = attachments.find(({ filename }) => filename === 'logo.png');
  expect(logo?.disposition).toBe('attachment');
  expect(logo?.contentId).toBeUndefined();
});

test('an image whose Content-ID has unusual characters is not sent as part of the text', async () => {
  const service = await broken();
  await deliver(service.address, withAttachments().replace('<logo@x>', '<logo(a)@x>'));
  const { id } = await messageIn(service.url, service.ada);
  const html = '<img src="cid:logo(a)@x">';
  expect((await service.send({ answers: id, html })).status).toBe(201);
  expect((await parse(service.state.received[0]?.text ?? '')).attachments).toEqual([]);
});

test('an answer brings only the images that it shows', async () => {
  const { url, address } = await personal();
  const to = await personal();
  await deliver(address, withAttachments());
  const { id } = await messageIn(url);
  const html = '<blockquote><img src="cid:logo@x"></blockquote>';
  const body = email({ to: [{ address: to.address }], html, answers: id });
  expect((await ada('POST', `${url}/messages`, body)).status).toBe(201);
  const [source = ''] = await delivered(to.address);
  expect((await parse(source)).attachments.map(({ filename }) => filename)).toEqual(['logo.png']);
});

test('only plain values are accepted, so nothing becomes a header, a command or a file', async () => {
  const service = await broken();
  const bad: object[] = [
    { from: 'eve@example.test' },
    { sender: { address: 'eve@example.test' } },
    { replyTo: 'eve@example.test' },
    { headers: { bcc: 'eve@example.test' } },
    { envelope: { to: 'eve@example.test' } },
    { attachments: [{ path: '/etc/passwd' }] },
    { text: { path: '/etc/passwd' } },
    { html: { href: 'http://127.0.0.1/' } },
    { raw: 'Subject: x' },
    { subject: 'Hi\r\nBcc: eve@example.test' },
    { subject: 'Hi\nBcc: eve@example.test' },
    { subject: 'Hi\u0000' },
    { subject: { path: '/etc/passwd' } },
    { subject: 'a'.repeat(1_001) },
    { to: [] },
    { to: 'bob@example.test' },
    { to: [{ name: 'Bob\r\nBcc: eve@example.test', address: 'bob@example.test' }] },
    { clientId: undefined },
    { clientId: '' },
    { clientId: 'a\u0000' },
    { answers: 'a', forwards: 'b' },
    ...[
      'bob@example.test\r\nRCPT TO:<eve@example.test>',
      'bob@example.test> NOTIFY=SUCCESS',
      'bob@example.test SIZE=1',
      'bob@example.test,eve@example.test',
      '<bob@example.test>',
      '"a b"@example.test',
      'bob@[127.0.0.1]',
      'bob',
      `${'a'.repeat(250)}@example.test`,
      '',
    ].map((address) => ({ to: [{ address }] })),
  ];
  for (const body of bad) {
    const response = await service.send(body);
    expect(response, JSON.stringify(body)).toMatchObject({
      status: 400,
      body: { code: 'validation_failed' },
    });
  }
  // They look like something else, but they are only text.
  const odd = { text: '/etc/passwd', html: 'file:///etc/passwd', subject: '=?utf-8?q?Hi=0A?=' };
  expect((await service.send({ ...odd, to: [{ address: '-oQtmp@example.test' }] })).status).toBe(
    201,
  );
  expect(service.state.received).toHaveLength(1);
  const [{ to, text } = { to: [], text: '' }] = service.state.received;
  expect(to).toEqual(['RCPT TO:<-oQtmp@example.test>']);
  expect(text).not.toContain('root:');
});

test('the sender is always the mailbox, whatever its name is', async () => {
  const service = await broken();
  const owner = await service.assign(
    service.space.id,
    { userId: 'ada' },
    { name: 'Eve <eve@example.test>\r\nBcc: eve@example.test' },
  );
  // The mail server accepts this, too, but it is not the address.
  await service.db.update(mailboxes).set({ username: owner.address.toUpperCase() });
  expect((await service.ada('POST', `${owner.url}/messages`, email())).status).toBe(201);
  const [received] = service.state.received;
  expect(received?.from).toContain(`<${owner.address}>`);
  expect(received?.to).toEqual(['RCPT TO:<bob@example.test>']);
  expect(received?.text).not.toMatch(/^bcc/im);
  expect(received?.text).toMatch(/^From: "Eve <eve@example\.test> Bcc: eve@example\.test"/m);
  expect((await parse(received?.text ?? '')).from).toEqual({
    name: 'Eve <eve@example.test> Bcc: eve@example.test',
    address: owner.address,
  });
});

test('HTML is cleaned before it is sent', async () => {
  const service = await broken();
  const html =
    '<p onclick="x()">Hi<script>alert(1)</script><img src="https://example.com/a.png">' +
    '<img src="file:///etc/passwd"><img src="data:image/png;base64,AAAA"></p>';
  expect((await service.send({ html })).status).toBe(201);
  const { html: sent } = await parse(service.state.received[0]?.text ?? '');
  expect(sent?.trim()).toBe('<p>Hi<img src="https://example.com/a.png" /></p>');
});

test('a message has at most 100 recipients', async () => {
  const service = await broken();
  const people = (count: number) =>
    Array.from({ length: count }, (_, index) => ({ address: `p${index}@example.test` }));
  expect((await service.send({ to: people(60), cc: people(41) })).status).toBe(400);
  expect((await service.send({ to: people(50), bcc: people(100).slice(50) })).status).toBe(201);
  expect(service.state.received[0]?.to).toHaveLength(100);
  // One person gets it once.
  const [bob, same] = [{ address: 'bob@example.test' }, { address: 'Bob@Example.test' }];
  expect((await service.send({ to: [bob, same], cc: [bob], bcc: [same] })).status).toBe(201);
  expect(service.state.received[1]?.to).toEqual(['RCPT TO:<bob@example.test>']);
});

test('only a member of the room sends from its mailbox', async () => {
  const shared = await mail.assign(space.id, { roomId: space.id });
  const own = await personal();
  const send = (who: Call, url: string) => who('POST', `${url}/messages`, email());
  await mail.server('PUT', '/v1/users/dan', { name: 'dan' });
  expect((await send(ada, shared.url)).status).toBe(201);
  expect(await send(space.as('bob'), shared.url)).toMatchObject({
    status: 403,
    body: { code: 'insufficient_role' },
  });
  for (const [who, url] of [
    [space.as('dan'), shared.url],
    [space.as('cleo'), own.url],
  ] as const) {
    expect(await send(who, url)).toMatchObject({
      status: 404,
      body: { code: 'mailbox_not_found' },
    });
  }
  expect((await send(mail.server, shared.url)).status).toBe(401);
});

test.each<[string, (service: Awaited<ReturnType<typeof broken>>) => Promise<unknown>, string]>([
  [
    'removed',
    ({ server, space }) => server('DELETE', `/v1/rooms/${space.id}/members/ada`),
    'mailbox_not_found',
  ],
  [
    'made a viewer',
    ({ server, space }) => server('PUT', `/v1/rooms/${space.id}/members/ada`, { role: 'viewer' }),
    'insufficient_role',
  ],
  [
    'blocked',
    ({ server }) => server('PUT', '/v1/users/ada', { name: 'ada', disabled: true }),
    'user_disabled',
  ],
])('nothing is sent for a person who is %s meanwhile', async (_name, act, code) => {
  const service = await broken();
  const shared = await service.assign(service.space.id, { roomId: service.space.id });
  const { imap } = service.connected;
  const use = imap.use.bind(imap);
  // While the message is prepared.
  vi.spyOn(imap, 'use').mockImplementationOnce(async (...request) => {
    await act(service);
    return use(...request);
  });
  const response = await service.ada('POST', `${shared.url}/messages`, email());
  expect(response.body.code).toBe(code);
  expect(service.state.connections).toBe(0);
  expect(await service.db.select().from(sends)).toEqual([]);
});

const at =
  (step: SmtpCommand['step'], act: (command: SmtpCommand) => void): SmtpBehaviour =>
  (command) => {
    if (command.step !== step) return false;
    act(command);
    return true;
  };

test('a refused message was not sent, and its clientId can be used again', async () => {
  const service = await broken(at('message', ({ send }) => send('554 5.7.1 Looks like spam')));
  const body = email();
  expect(await service.send(body)).toMatchObject({
    status: 422,
    body: {
      code: 'message_rejected',
      errors: [{ field: 'message', message: '554 5.7.1 Looks like spam' }],
    },
  });
  expect(await sources(service.address, 'Sent')).toEqual([]);
  service.state.behaviour = () => false;
  expect(await service.send(body)).toMatchObject({ status: 201, body: { state: 'sent' } });
});

test('without the mail server nothing is sent, and the clientId can be used again', async () => {
  const service = await broken(at('greeting', ({ socket }) => void socket.destroy()));
  const body = email();
  expect(await service.send(body)).toMatchObject({
    status: 503,
    body: { code: 'mail_server_unavailable' },
  });
  service.state.behaviour = () => false;
  expect(await service.send(body)).toMatchObject({ status: 201 });
  expect(service.state.received).toHaveLength(1);
});

test('refused recipients are listed, also when the request is repeated', async () => {
  const service = await broken(({ step, line, send }) => {
    if (step !== 'RCPT' || !line.includes('nobody')) return false;
    send('550 5.1.1 No such user');
    return true;
  });
  const body = email({
    to: [{ address: 'nobody@example.test' }, { address: 'bob@example.test' }],
    bcc: [{ address: 'nobody-else@example.test' }],
  });
  const reason = '550 5.1.1 No such user';
  expect(await service.send(body)).toMatchObject({
    status: 201,
    body: {
      state: 'sent',
      rejected: [
        { address: 'nobody@example.test', reason },
        { address: 'nobody-else@example.test', reason },
      ],
    },
  });
  expect(await service.send(body)).toMatchObject({
    status: 200,
    body: {
      state: 'sent',
      rejected: [
        { address: 'nobody@example.test', reason: null },
        { address: 'nobody-else@example.test', reason: null },
      ],
    },
  });
  expect(service.state.received).toHaveLength(1);
});

test('a copy that cannot be saved does not make a sent message look like a failure', async () => {
  const service = await broken();
  const body = email();
  service.state.behaviour = at('message', ({ send }) => {
    vi.spyOn(service.connected.imap, 'use').mockRejectedValue(new Error('Lost'));
    send('250 Ok');
  });
  const expected = { state: 'sent', savedToSent: false };
  expect(await service.send(body)).toMatchObject({ status: 201, body: expected });
  expect(await service.send(body)).toMatchObject({ status: 200, body: expected });
});

test('a large copy has more time than other commands', async () => {
  const service = await broken(undefined, { settings: { limitMs: 3_000 } });
  changeClients(service.connected.imap, (client) => {
    const append = client.append.bind(client);
    vi.spyOn(client, 'append').mockImplementation(async (...request) => {
      await new Promise((resolve) => setTimeout(resolve, 3_500));
      return append(...request);
    });
  });
  expect(await service.send()).toMatchObject({ body: { state: 'sent', savedToSent: true } });
});

test('a database that is lost after sending changes neither the answer nor what is sent', async () => {
  const service = await broken();
  const { db, logs } = service;
  const lost = () => ({
    set: () => ({ where: () => Promise.reject(new Error('Lost')) }),
    where: () => Promise.reject(new Error('Lost')),
  });
  const accepted = email();
  vi.spyOn(db, 'update').mockImplementation(lost as never);
  expect(await service.send(accepted)).toMatchObject({ status: 201, body: { state: 'sent' } });
  const refused = email();
  vi.spyOn(db, 'delete').mockImplementation(lost as never);
  service.state.behaviour = at('message', ({ send }) => send('554 No'));
  expect(await service.send(refused)).toMatchObject({
    status: 422,
    body: { code: 'message_rejected' },
  });
  expect(logs.join('')).toContain('mail_state_not_saved');
  vi.restoreAllMocks();
  service.state.behaviour = () => false;
  for (const body of [accepted, refused]) {
    expect(await service.send(body)).toMatchObject({ status: 200, body: { state: 'sending' } });
  }
  expect(service.state.received).toHaveLength(2);
});

test('when nobody knows whether a message was sent, it is never sent again', async () => {
  const service = await broken(at('message', ({ socket }) => void socket.destroy()));
  const body = email();
  const expected = { state: 'unknown', savedToSent: false, rejected: [] };
  expect(await service.send(body)).toMatchObject({ status: 201, body: expected });
  service.state.behaviour = () => false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    expect(await service.send(body)).toMatchObject({ status: 200, body: expected });
  }
  expect(service.state.received).toHaveLength(1);
  expect(await sources(service.address, 'Sent')).toEqual([]);
  expect(await service.send()).toMatchObject({ status: 201, body: { state: 'sent' } });
});

test('the same clientId many times at once, also on two replicas, sends one message', async () => {
  const first = await broken(({ step, send }) => {
    if (step !== 'message') return false;
    setTimeout(() => send('250 Ok'), 200);
    return true;
  });
  const second = await testMail({
    databases: first.databases,
    env: {
      MAIL_ENCRYPTION_KEYS: first.keys,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(first.port),
      JWT_PUBLIC_KEY: first.publicKey,
    },
    smtp: { tls: 'off' },
  });
  cleanups.push(second.close);
  const body = email();
  const token = await first.space.as('ada').token();
  const responses = await Promise.all(
    Array.from({ length: 24 }, async (_, index) => {
      const origin = index % 2 ? first.origin : second.origin;
      const response = await fetch(`${origin}${first.url}/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        state: ((await response.json()) as { state: string }).state,
      };
    }),
  );
  expect(first.state.received).toHaveLength(1);
  expect(responses.filter(({ status }) => status === 201)).toEqual([
    { status: 201, state: 'sent' },
  ]);
  for (const { status, state } of responses) {
    expect([200, 201]).toContain(status);
    expect(['sending', 'sent']).toContain(state);
  }
  expect(await first.send(body)).toMatchObject({ status: 200, body: { state: 'sent' } });
  expect(await sources(first.address, 'Sent')).toHaveLength(1);
});

test('a replica that is lost while it sends leaves nothing that is sent again', async () => {
  const service = await broken();
  const body = email();
  // Everything it can leave behind is the row, which it cannot change any more.
  let isLost = false;
  service.state.behaviour = at('message', () => {
    isLost = true;
  });
  const lost = service.send(body);
  await expect.poll(() => isLost).toBe(true);
  const [row] = await service.db.select().from(sends);
  expect(row?.state).toBe('sending');
  await lost;
  service.state.behaviour = () => false;
  const age = async (time: string) => {
    await service.db.update(sends).set({
      state: 'sending',
      savedToSent: null,
      createdAt: sql`clock_timestamp() - ${time}::interval`,
    });
    return service.send(body);
  };
  expect(await age('5 minutes')).toMatchObject({
    status: 200,
    body: { state: 'sending', savedToSent: null },
  });
  expect(await age('7 minutes')).toMatchObject({ status: 200, body: { state: 'unknown' } });
  expect(service.state.received).toHaveLength(1);
});

test.each([
  // Another replica has said `unknown` by now.
  ['7 minutes', 'unknown'],
  // Nobody has been told anything.
  ['2 minutes', 'sent'],
])('a replica that was frozen for %s sends nothing when it continues', async (time, later) => {
  const service = await broken();
  const { smtp } = service.connected;
  const send = smtp.send.bind(smtp);
  const frozen = Promise.withResolvers<void>();
  const isFrozen = Promise.withResolvers<void>();
  vi.spyOn(smtp, 'send').mockImplementationOnce(async (...request) => {
    await service.db.update(sends).set({ createdAt: sql`clock_timestamp() - ${time}::interval` });
    isFrozen.resolve();
    await frozen.promise;
    return send(...request);
  });
  const body = email();
  const first = service.send(body);
  // Before, another request with the same `clientId` could be the one that is sent.
  await isFrozen.promise;
  expect((await service.send(body)).body.state).toBe(later === 'unknown' ? 'unknown' : 'sending');
  frozen.resolve();
  expect(await first).toMatchObject({ status: 503, body: { code: 'service_unavailable' } });
  expect(service.state.lines.filter((line) => /MAIL|RCPT|DATA/.test(line))).toEqual([]);
  expect((await service.send(body)).body.state).toBe(later);
  expect(service.state.received).toHaveLength(later === 'sent' ? 1 : 0);
});

test('without the database right before sending, nothing is sent', async () => {
  const service = await broken();
  const { smtp } = service.connected;
  const send = smtp.send.bind(smtp);
  vi.spyOn(smtp, 'send').mockImplementationOnce((...request) => {
    vi.spyOn(service.db, 'select').mockImplementation(() => {
      throw new Error('Lost');
    });
    return send(...request);
  });
  expect(await service.send()).toMatchObject({
    status: 503,
    body: { code: 'service_unavailable' },
  });
  expect(service.state.received).toEqual([]);
});

test('a clientId belongs to one message of one person in one mailbox', async () => {
  const service = await broken();
  const body = email();
  expect((await service.send(body)).status).toBe(201);
  const changes = [
    { text: 'Hi Rob' },
    { subject: 'Hello!' },
    { to: [{ address: 'rob@example.test' }] },
    { cc: [{ address: 'rob@example.test' }] },
  ];
  for (const change of changes) {
    expect(await service.send({ ...body, ...change })).toMatchObject({
      status: 409,
      body: { code: 'client_id_conflict' },
    });
  }
  expect(service.state.received).toHaveLength(1);
  const shared = await service.assign(service.space.id, { roomId: service.space.id });
  for (const who of ['ada', 'cleo']) {
    const sent = await service.space.as(who)('POST', `${shared.url}/messages`, body);
    expect(sent.status).toBe(201);
  }
  expect(service.state.received).toHaveLength(3);
});

test('what is kept about a sent message says nothing about it, and is deleted', async () => {
  const service = await broken();
  const kept = email();
  await service.send(kept);
  const old = email();
  await service.send(old);
  const age = (clientId: string, days: number) =>
    service.db
      .update(sends)
      .set({ createdAt: sql`clock_timestamp() - ${`${days} days`}::interval` })
      .where(eq(sends.clientId, clientId));
  await age(kept.clientId, 29);
  await age(old.clientId, 31);
  await service.deleteOldSends();
  const rows = await service.db.select().from(sends);
  expect(rows.map(({ clientId }) => clientId)).toEqual([kept.clientId]);
  expect(JSON.stringify(rows)).not.toMatch(/bob|Hello|Hi Bob/);
  // The mailbox of a room stays when a person is deleted, but not what they sent from it.
  const shared = await service.assign(service.space.id, { roomId: service.space.id });
  await service.ada('POST', `${shared.url}/messages`, email());
  expect(await service.db.select().from(sends)).toHaveLength(2);
  await service.server('DELETE', '/v1/users/ada');
  await service.handleEvents();
  expect(await service.db.select().from(sends)).toEqual([]);
});

test('a message above a limit is not sent, and the error says the limit', async () => {
  const service = await broken(undefined, { env: { MAX_MESSAGE_BYTES: '20000' } });
  await deliver(service.address, withAttachments());
  const { id: forwards } = await messageIn(service.url, service.ada);
  const tooLarge = (limit: number) => ({
    status: 422,
    body: {
      code: 'message_too_large',
      errors: [{ field: 'message', message: `At most ${limit} bytes` }],
    },
  });
  // Only after encoding.
  const text = 'ż'.repeat(7_500);
  expect(await service.send({ text })).toMatchObject(tooLarge(20_000));
  expect(await service.send({ forwards, text: 'a\n'.repeat(7_000) })).toMatchObject(
    tooLarge(20_000),
  );
  expect(service.state.connections).toBe(0);
  service.state.extensions.push('SIZE 5000');
  const body = email({ text: 'a\n'.repeat(3_000) });
  expect(await service.send(body)).toMatchObject(tooLarge(5_000));
  expect((await service.send({ ...body, text: 'Short' })).status).toBe(201);
  expect(await service.send({ text: 'a'.repeat(3_000_000) })).toMatchObject({
    status: 413,
    body: { code: 'payload_too_large' },
  });
});

test('attachments that can never fit are not loaded', async () => {
  const service = await broken(undefined, { env: { MAX_MESSAGE_BYTES: '4000' } });
  await deliver(service.address, withAttachments());
  const { id } = await messageIn(service.url, service.ada);
  const use = vi.spyOn(service.connected.imap, 'use');
  expect((await service.send({ forwards: id })).body.code).toBe('message_too_large');
  // Only for the structure of the original.
  expect(use).toHaveBeenCalledTimes(1);
});

test('few large messages are in memory at once, and small ones do not wait for them', async () => {
  const service = await broken();
  const { large, small } = service.connected.places;
  const takes = [vi.spyOn(large, 'take'), vi.spyOn(small, 'take')];
  const counts = () => takes.map(({ mock }) => mock.calls.length);
  expect((await service.send()).status).toBe(201);
  expect(counts()).toEqual([0, 1]);
  // Also larger than the limit of other requests.
  expect((await service.send({ text: `${'a'.repeat(74)}\n`.repeat(20_000) })).status).toBe(201);
  expect(counts()).toEqual([1, 1]);
});

test('an original that is gone is not found, and nothing is sent', async () => {
  const service = await broken();
  await deliver(service.address, withAttachments());
  const { id } = await messageIn(service.url, service.ada);
  await outside(service.address, async (client) => {
    await client.mailboxOpen('INBOX');
    await client.messageDelete('1:*');
  });
  for (const body of [{ answers: id }, { forwards: id }, { forwards: 'nonsense' }]) {
    expect(await service.send(body)).toMatchObject({
      status: 404,
      body: { code: 'message_not_found' },
    });
  }
  expect(service.state.connections).toBe(0);
});

test('attachments are loaded one after another, and none outlasts its place', async () => {
  const service = await broken(undefined, { env: { MAX_MESSAGE_BYTES: '3000000' } });
  const parts = Array.from({ length: 5 }, (_, index) =>
    [
      '--x',
      `Content-Type: application/zip; name=${index}.zip`,
      'Content-Transfer-Encoding: base64',
      '',
      randomBytes(420_000).toString('base64').replace(/.{76}/g, '$&\n'),
    ].join('\n'),
  );
  const start = 'Subject: Files\nContent-Type: multipart/mixed; boundary=x\n\n';
  await deliver(service.address, `${start}${parts.join('\n')}\n--x--`);
  const { id } = await messageIn(service.url, service.ada);
  const events: string[] = [];
  const { imap, places } = service.connected;
  const [use, take] = [imap.use.bind(imap), places.large.take.bind(places.large)];
  let running = 0;
  let most = 0;
  vi.spyOn(places.large, 'take').mockImplementation(async (mailboxId) => {
    const place = await take(mailboxId);
    return {
      release: () => {
        events.push(`released with ${running} running`);
        place.release();
      },
    };
  });
  vi.spyOn(imap, 'use').mockImplementation(async (...request) => {
    running += 1;
    most = Math.max(most, running);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return use(...request).finally(() => {
      running -= 1;
    });
  });
  // It is only too large after encoding, so this is found in the middle.
  expect((await service.send({ forwards: id, text: 'ż'.repeat(100_000) })).body.code).toBe(
    'message_too_large',
  );
  expect(events).toEqual(['released with 0 running']);
  expect(most).toBe(1);
});

test.each(['base64', ''])(
  'closing an attachment waits for what is loading (%s)',
  async (encoding) => {
    const content = Buffer.alloc(256 * 1024, 'AAAA');
    const second = Promise.withResolvers<Buffer>();
    let loads = 0;
    const imap = {
      use: () => {
        loads += 1;
        return loads === 1 ? Promise.resolve(content) : second.promise;
      },
    };
    const position = { folder: 'INBOX', uidValidity: '1', uid: 1 };
    const structure = { texts: [], attachments: [], encodings: new Map([['2', encoding]]) };
    const attachment = { id: '2', name: 'a', type: 'a/b', size: 1_000_000, contentId: null };
    const stream = readAttachment(
      { imap } as never,
      {} as never,
      position,
      structure as never,
      attachment as never,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(loads).toBe(0);
    stream.on('data', () => {});
    await expect.poll(() => loads).toBe(2);
    let isClosed = false;
    stream.once('close', () => {
      isClosed = true;
    });
    stream.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(isClosed).toBe(false);
    second.resolve(content);
    await expect.poll(() => isClosed).toBe(true);
    expect(loads).toBe(2);
  },
);

test('a copy is saved only in a folder that is certainly the one for sent messages', async () => {
  const service = await broken();
  await outside(service.address, async (client) => {
    await client.mailboxCreate(['Clients', 'Sent']);
  });
  // As on a server that marks no folder and has none for sent messages at the top.
  changeClients(service.connected.imap, (client) => {
    const list = client.list.bind(client);
    vi.spyOn(client, 'list').mockImplementation(async (...request) =>
      (await list(...request)).flatMap((folder) => {
        if (folder.path === 'Sent') return [];
        const isGuessed = folder.path.endsWith('Sent');
        return isGuessed
          ? [{ ...folder, specialUse: '\\Sent', specialUseSource: 'name' as const }]
          : [folder];
      }),
    );
  });
  expect(await service.send()).toMatchObject({ body: { state: 'sent', savedToSent: false } });
});

test('an original that disappears while it is forwarded stops the message', async () => {
  const service = await broken();
  await deliver(service.address, withAttachments());
  const { id } = await messageIn(service.url, service.ada);
  const { imap } = service.connected;
  const use = imap.use.bind(imap);
  let calls = 0;
  vi.spyOn(imap, 'use').mockImplementation(async (...request) => {
    calls += 1;
    if (calls === 2) {
      await outside(service.address, async (client) => {
        await client.mailboxOpen('INBOX');
        await client.messageDelete('1:*');
      });
    }
    return use(...request);
  });
  expect(await service.send({ forwards: id })).toMatchObject({
    status: 404,
    body: { code: 'message_not_found' },
  });
  expect(service.state.connections).toBe(0);
});

test('the log says what happened, without what people wrote', async () => {
  const service = await broken(({ step, line, send }) => {
    if (step !== 'RCPT' || !line.includes('nobody')) return false;
    send('550 5.1.1 nobody@example.test is a secret');
    return true;
  });
  const secret = { subject: 'secret plan', text: 'secret text' };
  await service.send({ ...secret, to: [{ name: 'secret name', address: 'bob@secret.test' }] });
  await service.send({ ...secret, to: [{ address: 'nobody@example.test' }] });
  service.state.behaviour = at('message', ({ socket }) => void socket.destroy());
  await service.send(secret);
  service.state.behaviour = at('AUTH', ({ send }) => send('535 secret'));
  await service.send(secret);
  const log = service.logs.join('');
  for (const state of ['sent', 'unknown', 'message_rejected', 'mailbox_unavailable']) {
    expect(log).toContain(state);
  }
  expect(log).toContain(service.id);
  expect(log).not.toMatch(/secret|nobody|@example|bob@/);
});
