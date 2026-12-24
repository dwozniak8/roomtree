import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { fakeServer } from './fake-server.js';
import { deliver, plain, server, type TestMail, testMail } from './helpers.js';

let mail: TestMail;
beforeAll(async () => {
  mail = await testMail();
});
afterAll(() => mail.close());

const NOT_FOUND = { status: 404, body: { code: 'mailbox_not_found' } };
const newAddress = () => `${randomUUID()}@example.test`;

test('the server key assigns a mailbox, and its password never comes back', async () => {
  const space = await mail.space({ ada: 'member' });
  const address = newAddress();
  const input = { spaceId: space.id, userId: 'ada', address, password: server.password };
  const created = await mail.server('POST', '/v1/mailboxes', { ...input, name: 'Work' });
  expect(created).toEqual({
    status: 201,
    body: {
      id: expect.any(String),
      spaceId: space.id,
      userId: 'ada',
      roomId: null,
      address,
      name: 'Work',
      username: address,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    },
  });
  const listed = await mail.server('GET', '/v1/mailboxes?userId=ada');
  expect(listed.body.items).toContainEqual(created.body);
  expect((await mail.server('GET', `/v1/mailboxes?roomId=${space.room}`)).body.items).toEqual([]);
  // A person does not see how the service signs in.
  const { username: _, ...visible } = created.body;
  expect((await space.as('ada')('GET', '/v1/mailboxes')).body.items).toEqual([visible]);

  const { rows } = await mail.db.execute(sql`select * from mailboxes where address = ${address}`);
  expect(JSON.stringify(rows)).not.toContain(server.password);

  const again = { ...input, address: address.toUpperCase(), userId: undefined, roomId: space.room };
  expect(await mail.server('POST', '/v1/mailboxes', again)).toMatchObject({
    status: 409,
    body: { code: 'mailbox_address_taken' },
  });
});

test('nothing is saved without a valid password and owner', async () => {
  const [space, other] = [await mail.space({ ada: 'member' }), await mail.space({ bob: 'admin' })];
  const address = newAddress();
  const valid = { spaceId: space.id, userId: 'ada', address, password: server.password };
  const refusals: [object, number, string][] = [
    [{ ...valid, password: 'wrong' }, 422, 'mailbox_login_failed'],
    [{ ...valid, userId: 'nobody' }, 404, 'user_not_found'],
    [{ ...valid, spaceId: randomUUID() }, 404, 'room_not_found'],
    [{ ...valid, spaceId: space.room }, 404, 'room_not_found'],
    [{ ...valid, userId: undefined, roomId: other.room }, 404, 'room_not_found'],
    [{ ...valid, roomId: space.room }, 400, 'validation_failed'],
    [{ ...valid, userId: undefined }, 400, 'validation_failed'],
    [{ ...valid, address: 'ada' }, 400, 'validation_failed'],
    [{ ...valid, password: 'a\r\nb' }, 400, 'validation_failed'],
    [{ ...valid, username: 'a\0b' }, 400, 'validation_failed'],
    [{ ...valid, host: 'evil.test' }, 400, 'validation_failed'],
  ];
  for (const [body, status, code] of refusals) {
    expect(await mail.server('POST', '/v1/mailboxes', body), code).toMatchObject({
      status,
      body: { code },
    });
  }
  const { rows } = await mail.db.execute(sql`select 1 from mailboxes where address = ${address}`);
  expect(rows).toEqual([]);
  const ada = await space.as('ada')('POST', '/v1/mailboxes', valid);
  expect(ada).toMatchObject({ status: 401, body: { code: 'credentials_required' } });
});

test('a changed password is checked first, and used from the next request on', async () => {
  const space = await mail.space({ ada: 'member' });
  const { url } = await mail.assign(space.id, { userId: 'ada' });
  const ada = space.as('ada');
  expect((await ada('GET', `${url}/folders`)).status).toBe(200);

  expect(await mail.server('PATCH', url, { password: 'wrong' })).toMatchObject({
    status: 422,
    body: { code: 'mailbox_login_failed' },
  });
  expect((await ada('GET', `${url}/folders`)).status).toBe(200);

  const renamed = await mail.server('PATCH', url, { name: 'Private', password: server.password });
  expect(renamed).toMatchObject({ status: 200, body: { name: 'Private' } });
  expect(await mail.server('PATCH', url, { name: null })).toMatchObject({ body: { name: null } });
  expect(await mail.server('PATCH', url, {})).toMatchObject({ status: 400 });

  // Another username opens another mailbox of the mail server.
  const other = newAddress();
  await deliver(other, plain('Elsewhere'));
  expect(await mail.server('PATCH', url, { username: other })).toMatchObject({ status: 200 });
  const listed = await ada('GET', `${url}/messages?folder=INBOX`);
  expect(listed.body.items).toMatchObject([{ subject: 'Elsewhere' }]);

  for (const missing of [randomUUID(), 'x']) {
    const patched = await mail.server('PATCH', `/v1/mailboxes/${missing}`, { name: 'x' });
    expect(patched).toMatchObject(NOT_FOUND);
    expect(await mail.server('DELETE', `/v1/mailboxes/${missing}`)).toMatchObject(NOT_FOUND);
  }
  expect((await mail.server('DELETE', url)).status).toBe(204);
  expect(await ada('GET', `${url}/folders`)).toMatchObject(NOT_FOUND);
});

test('only its owner opens a mailbox, whatever connection is already open', async () => {
  const space = await mail.space({
    ada: 'member',
    boss: 'admin',
    reader: 'viewer',
    leaver: 'member',
  });
  const [other] = [await mail.space({ ada: 'admin', stranger: 'admin' })];
  const own = await mail.assign(space.id, { userId: 'ada' });
  const shared = await mail.assign(space.id, { roomId: space.room });
  await deliver(own.address, plain('Private'));
  await deliver(shared.address, plain('Shared'));

  const id = async (who: ReturnType<typeof space.as>, url: string) =>
    (await who('GET', `${url}/messages?folder=INBOX`)).body.items?.[0]?.id;
  // Leaves open connections behind, which the next requests must not get.
  const ownId = await id(space.as('ada'), own.url);
  const sharedId = await id(space.as('reader'), shared.url);
  expect(ownId && sharedId).toBeTruthy();

  const paths = (url: string, message: string) => [
    `${url}/folders`,
    `${url}/messages?folder=INBOX`,
    `${url}/messages/${message}`,
    `${url}/messages/${message}/attachments/1`,
  ];
  for (const path of [...paths(own.url, ownId), ...paths(own.url, sharedId)]) {
    for (const who of [
      space.as('boss'),
      space.as('reader'),
      other.as('ada'),
      other.as('stranger'),
    ]) {
      expect(await who('GET', path), path).toMatchObject(NOT_FOUND);
    }
    expect(await mail.server('GET', path), path).toMatchObject({ status: 401 });
  }
  for (const path of paths(shared.url, sharedId)) {
    expect(await other.as('ada')('GET', path), path).toMatchObject(NOT_FOUND);
  }
  const list = async (who: ReturnType<typeof space.as>) =>
    (await who('GET', '/v1/mailboxes')).body.items.map((mailbox: { id: string }) => mailbox.id);
  expect(await list(space.as('ada'))).toEqual([own.id, shared.id]);
  expect(await list(space.as('boss'))).toEqual([shared.id]);
  expect(await list(other.as('ada'))).toEqual([]);
  // The ID of a message from one mailbox opens nothing in another.
  const mixed = await space.as('ada')('GET', `${shared.url}/messages/${ownId}`);
  expect(mixed.body.code ?? mixed.body.subject).not.toBe('Private');

  // Access ends at once, although the connection of the mailbox stays open.
  const late = await mail.assign(space.id, { userId: 'leaver' });
  const leaver = space.as('leaver');
  expect((await leaver('GET', `${late.url}/folders`)).status).toBe(200);
  expect((await leaver('GET', `${shared.url}/folders`)).status).toBe(200);
  await mail.server('DELETE', `/v1/rooms/${space.id}/members/leaver`);
  expect(await leaver('GET', `${late.url}/folders`)).toMatchObject(NOT_FOUND);
  expect(await leaver('GET', `${shared.url}/folders`)).toMatchObject(NOT_FOUND);
  await mail.server('PUT', '/v1/users/ada', { name: 'ada', disabled: true });
  expect(await space.as('ada')('GET', `${own.url}/folders`)).toMatchObject({
    status: 403,
    body: { code: 'user_disabled' },
  });
});

test('a private room keeps its mailbox to itself', async () => {
  const space = await mail.space({ ann: 'member', bob: 'member' });
  const created = await space.as('ann')('POST', `/v1/rooms/${space.id}/children`, {
    name: 'Secret',
    isPrivate: true,
  });
  const { url } = await mail.assign(space.id, { roomId: created.body.id });
  expect((await space.as('ann')('GET', `${url}/folders`)).status).toBe(200);
  expect(await space.as('bob')('GET', `${url}/folders`)).toMatchObject(NOT_FOUND);
  expect((await space.as('bob')('GET', '/v1/mailboxes')).body.items).toEqual([]);
});

test('the mailboxes of a deleted person, room or space are removed', async () => {
  const space = await mail.space({ temp: 'member', ada2: 'member' });
  const other = await mail.space({ ada2: 'member' });
  const [person, room, kept, inSpace] = [
    await mail.assign(space.id, { userId: 'temp' }),
    await mail.assign(space.id, { roomId: space.room }),
    await mail.assign(space.id, { userId: 'ada2' }),
    await mail.assign(other.id, { userId: 'ada2' }),
  ];
  await deliver(room.address, plain('Stays on the server'));
  await mail.server('DELETE', '/v1/users/temp');
  await mail.server('DELETE', `/v1/rooms/${space.room}`);
  await mail.server('DELETE', `/v1/rooms/${other.id}`);
  await mail.handleEvents();
  const { rows } = await mail.db.execute<{ id: string }>(sql`select id from mailboxes`);
  const ids = rows.map(({ id }) => id);
  expect(ids).toContain(kept.id);
  for (const { id } of [person, room, inSpace]) expect(ids).not.toContain(id);

  // The mail is still there for the next owner.
  const again = { spaceId: space.id, userId: 'ada2', address: room.address };
  const assigned = await mail.server('POST', '/v1/mailboxes', {
    ...again,
    password: server.password,
  });
  const listed = await space.as('ada2')(
    'GET',
    `/v1/mailboxes/${assigned.body.id}/messages?folder=INBOX`,
  );
  expect(listed.body.items).toMatchObject([{ subject: 'Stays on the server' }]);
});

test('the list has pages', async () => {
  const space = await mail.space({ pat: 'member' });
  const all: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    all.push((await mail.assign(space.id, { userId: 'pat' })).id);
  }
  const pat = space.as('pat');
  const first = await pat('GET', '/v1/mailboxes?limit=2');
  const second = await pat('GET', `/v1/mailboxes?limit=2&cursor=${first.body.nextCursor}`);
  const ids = [...first.body.items, ...second.body.items].map(({ id }) => id);
  expect(ids).toEqual(all);
  expect(second.body.nextCursor).toBeNull();
});

test('keys can be replaced without losing a password', async () => {
  const space = await mail.space({ kim: 'member' });
  const { url, id } = await mail.assign(space.id, { userId: 'kim' });
  const stored = async () => {
    const { rows } = await mail.db.execute<{ password: string }>(
      sql`select password from mailboxes where id = ${id}`,
    );
    return rows[0]?.password;
  };
  const before = await stored();
  const [next, unrelated] = [randomBytes(32), randomBytes(32)].map((key) => key.toString('base64'));
  const { databases } = mail;

  const both = await testMail({
    databases,
    env: { MAIL_ENCRYPTION_KEYS: `${next},${mail.keys}` },
  });
  await both.renew();
  const renewed = await stored();
  expect(renewed).not.toBe(before);
  await both.renew();
  expect(await stored()).toBe(renewed);
  await both.close();

  const single = await testMail({ databases, env: { MAIL_ENCRYPTION_KEYS: next } });
  const signIn = { password: server.password };
  expect((await single.server('PATCH', url, { username: 'x@example.test' })).status).toBe(200);
  await single.close();

  const wrong = await testMail({ databases, env: { MAIL_ENCRYPTION_KEYS: unrelated } });
  await expect(wrong.renew()).rejects.toThrow(id);
  expect(await wrong.server('PATCH', url, { username: 'x@example.test' })).toMatchObject({
    status: 503,
    body: { code: 'mailbox_unavailable' },
  });
  // Saving the password again repairs the mailbox.
  expect((await wrong.server('PATCH', url, signIn)).status).toBe(200);
  await wrong.close();
});

test('a password copied to the row of another mailbox does not open it', async () => {
  const space = await mail.space({ eve: 'member', sam: 'member' });
  const [victim, own] = [
    await mail.assign(space.id, { userId: 'sam' }),
    await mail.assign(space.id, { userId: 'eve' }),
  ];
  await mail.db.execute(sql`
    update mailboxes set (username, password) =
      (select username, password from mailboxes where id = ${victim.id})
    where id = ${own.id}`);
  expect(await space.as('eve')('GET', `${own.url}/folders`)).toMatchObject({
    status: 503,
    body: { code: 'mailbox_unavailable' },
  });
  expect(mail.logs.join('')).toContain(`mailbox ${own.id}`);
});

test('no password, address or text of a message is in an answer or a log', async () => {
  const secret = `s3cret-${randomUUID()}`;
  const encoded = Buffer.from(secret).toString('base64').slice(0, 20);
  const answers: string[] = [];
  let isHostile = false;
  const hostile = await fakeServer({
    behaviour: ({ tag, name, line, send }) => {
      if (!isHostile) return false;
      if (line.includes('SELECT') || line.includes('EXAMINE')) {
        send(`${tag} BAD ${secret} ada@private.test`);
        return true;
      }
      if (name === 'LIST') {
        send(`* BYE ${secret} ada@private.test`);
        send(`${tag} NO [SERVERBUG] ${secret}`);
        return true;
      }
      return false;
    },
  });
  const other = await testMail({
    env: { IMAP_HOST: hostile.host, IMAP_PORT: String(hostile.port), MAIL_TLS: 'off' },
  });
  const space = await other.space({ ada: 'member' });
  const address = 'ada@private.test';
  const input = { spaceId: space.id, userId: 'ada', address, password: secret };
  const created = await other.server('POST', '/v1/mailboxes', input);
  expect(created.status).toBe(201);
  const url = `/v1/mailboxes/${created.body.id}`;
  const working = await space.as('ada')('GET', `${url}/folders`);
  expect(working).toMatchObject({ status: 200, body: { items: [{ path: 'INBOX' }] } });
  isHostile = true;
  for (const path of ['/folders', '/messages?folder=INBOX', '/messages?folder=INBOX&q=private']) {
    const answer = await space.as('ada')('GET', url + path);
    expect(answer).toMatchObject({ status: 503, body: { code: 'mail_server_unavailable' } });
    answers.push(JSON.stringify(answer));
  }
  await hostile.close();
  const down = await space.as('ada')('GET', `${url}/folders`);
  expect(down).toMatchObject({ status: 503, body: { code: 'mail_server_unavailable' } });
  const taken = await other.server('POST', '/v1/mailboxes', input);
  const refused = await other.server('PATCH', url, { password: secret });
  answers.push(JSON.stringify([down, taken, refused]));
  const everything = [...answers, ...other.logs].join('\n');
  expect(everything).toContain('mail_server_unavailable');
  expect(everything).not.toContain(secret);
  expect(everything).not.toContain(encoded);
  expect(everything).not.toContain('private');
  await other.close();
});
