import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { decodePosition, encodePosition } from '../src/ids.js';
import { fakeServer } from './fake-server.js';
import {
  type Call,
  changeClients,
  deliver,
  outside,
  plain,
  sources,
  type TestMail,
  testMail,
} from './helpers.js';

let mail: TestMail;
let space: Awaited<ReturnType<TestMail['space']>>;
let ada: Call;
beforeAll(async () => {
  mail = await testMail();
  space = await mail.space({ ada: 'member', bob: 'viewer', cleo: 'admin' });
  ada = space.as('ada');
});
afterAll(() => mail.close());
afterEach(() => vi.restoreAllMocks());

const mailbox = () => mail.assign(space.id, { userId: 'ada' });
const list = async (url: string, folder = 'INBOX', more = '') =>
  (await ada('GET', `${url}/messages?folder=${encodeURIComponent(folder)}${more}`)).body.items;
const NOT_FOUND = { status: 404, body: { code: 'message_not_found' } };

/** Makes the real server look like one without these extensions. */
const without = (...capabilities: string[]) =>
  changeClients(mail.connected.imap, (client) => {
    for (const name of capabilities) client.capabilities.delete(name);
  });

test('a message is marked as read and flagged, and back', async () => {
  const { url, address } = await mailbox();
  await deliver(address, plain('One'));
  await deliver(address, plain('Two'));
  const [{ id }] = await list(url);
  const patch = (body: object) => ada('PATCH', `${url}/messages/${id}`, body);
  expect(await patch({ read: true, flagged: true })).toMatchObject({
    status: 200,
    body: { message: { id, subject: 'Two', read: true, flagged: true } },
  });
  expect(await list(url)).toMatchObject([
    { subject: 'Two', read: true, flagged: true },
    { subject: 'One', read: false, flagged: false },
  ]);
  expect(await patch({ read: false })).toMatchObject({
    body: { message: { read: false, flagged: true } },
  });
  expect(await patch({ flagged: false })).toMatchObject({ body: { message: { flagged: false } } });
  for (const body of [{}, { read: 'yes' }, { answered: true }, { folder: '' }, { folder: 'a\n' }]) {
    expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
  }
});

test.each<[string, string[]]>([
  ['with MOVE', []],
  ['without MOVE', ['MOVE']],
  ['without UIDPLUS', ['UIDPLUS']],
  ['without both', ['MOVE', 'UIDPLUS']],
])('a message moves with a new ID, and no other one is touched, %s', async (_name, missing) => {
  const { url, address } = await mailbox();
  await outside(address, (client) => client.mailboxCreate('Projects & more'));
  // Another program has marked this one, and may still change its mind.
  await deliver(address, plain('Marked'), { flags: ['\\Deleted'] });
  await deliver(address, plain('Stays'));
  await deliver(address, plain('Moves'));
  const reference = (await list(url))[0].reference;
  const [{ id }] = await list(url);
  without(...missing);
  const moved = await ada('PATCH', `${url}/messages/${id}`, {
    read: true,
    folder: 'Projects & more',
  });
  expect(moved).toMatchObject({
    status: 200,
    body: { message: { folder: 'Projects & more', subject: 'Moves', read: true, reference } },
  });
  const { message } = moved.body;
  expect(message.id).not.toBe(id);
  expect(await list(url, 'Projects & more')).toMatchObject([{ id: message.id }]);
  expect((await ada('GET', `${url}/messages/${message.id}`)).body.text).toContain('Hello');
  expect(await ada('GET', `${url}/messages/${id}`)).toMatchObject(NOT_FOUND);
  expect((await list(url)).map(({ subject }: { subject: string }) => subject)).toEqual(['Stays']);
  const found = await ada('GET', `/v1/messages?ids=${reference}`);
  expect(found.body.items).toMatchObject([{ id: message.id }]);
  // What is really on the server.
  const left = (await sources(address)).map(({ text, flags }) => [
    /Subject: (\w+)/.exec(text)?.[1],
    flags,
  ]);
  const both = missing.length === 2;
  expect(left).toEqual([
    ['Marked', ['\\Deleted']],
    ['Stays', []],
    ...(both ? [['Moves', ['\\Deleted', '\\Seen']]] : []),
  ]);
});

test('moving to a folder that does not exist changes nothing', async () => {
  const { url, address } = await mailbox();
  await deliver(address, plain('One'));
  const [{ id }] = await list(url);
  for (const folder of ['Nowhere', 'INBOX/', '../ada', '*', 'Sent"']) {
    expect(await ada('PATCH', `${url}/messages/${id}`, { read: true, folder })).toMatchObject({
      status: 404,
      body: { code: 'folder_not_found' },
    });
  }
  expect(await list(url)).toMatchObject([{ id, read: false }]);
  const same = await ada('PATCH', `${url}/messages/${id}`, { folder: 'INBOX' });
  expect(same).toMatchObject({ status: 200, body: { message: { id } } });
});

test('a message without a Message-ID is found after a move, too', async () => {
  const { url, address } = await mailbox();
  await deliver(address, plain('Other').replace(/Message-ID.*\n/, ''), { folder: 'Other' });
  await deliver(address, plain('Nameless').replace(/Message-ID.*\n/, ''));
  const [{ id }] = await list(url);
  without('UIDPLUS');
  const moved = await ada('PATCH', `${url}/messages/${id}`, { folder: 'Other' });
  expect(moved.body.message).toMatchObject({ subject: 'Nameless', folder: 'Other' });
});

/** Another program does something right before or after the server moves a message. */
const around = ({ before, after }: Record<string, () => Promise<unknown>>) =>
  changeClients(mail.connected.imap, (client) => {
    client.capabilities.delete('UIDPLUS');
    const move = client.messageMove.bind(client);
    vi.spyOn(client, 'messageMove').mockImplementation(async (...request) => {
      await before?.();
      const moved = await move(...request);
      await after?.();
      // Such a server does not say where the message is.
      return moved && { path: moved.path, destination: moved.destination };
    });
  });

test('a moved message is not mistaken for another one', async () => {
  const { url, address } = await mailbox();
  const [one, two] = [plain('One', 'Hello', '<1@x>'), plain('Two', 'Hello', '<2@x>')];
  expect(one.length).toBe(two.length);
  await deliver(address, one, { folder: 'Other' });
  await deliver(address, one);
  await deliver(address, one);
  around({ before: () => deliver(address, two, { folder: 'Other' }) });
  const [{ id }] = await list(url);
  const moved = await ada('PATCH', `${url}/messages/${id}`, { folder: 'Other' });
  expect(moved.body.message).toMatchObject({ subject: 'One', folder: 'Other' });
  vi.restoreAllMocks();
  const [, other, oldest] = await list(url, 'Other');
  expect(other.subject).toBe('Two');
  expect(moved.body.message.id).not.toBe(oldest.id);
  // Now it is gone again at once, and only older ones that look the same are left.
  const uids = async () =>
    outside(address, async (client) => {
      await client.mailboxOpen('Other');
      return (await client.search({ all: true }, { uid: true })) || [];
    });
  const before = await uids();
  await outside(address, async (client) => {
    await client.mailboxOpen('Other');
    await client.messageDelete(before.slice(1).join(), { uid: true });
  });
  const after = () =>
    outside(address, async (client) => {
      await client.mailboxOpen('Other');
      await client.messageDelete('*');
    });
  around({ after });
  const [last] = await list(url);
  expect(await ada('PATCH', `${url}/messages/${last.id}`, { folder: 'Other' })).toEqual({
    status: 200,
    body: { message: null },
  });
  expect(await uids()).toEqual(before.slice(0, 1));
});

test('only the trash itself deletes for good, not a folder below it or with a similar name', async () => {
  const { url, address } = await mailbox();
  const others = await outside(address, async (client) => {
    const paths: string[] = [];
    for (const name of [['Trash', 'Old'], ['Trashed']]) {
      const { path } = await client.mailboxCreate(name);
      await client.append(path, plain('One').replace(/\n/g, '\r\n'));
      paths.push(path);
    }
    return paths;
  });
  for (const folder of others) {
    const [{ id }] = await list(url, folder);
    expect((await ada('DELETE', `${url}/messages/${id}`)).status).toBe(204);
    expect(await list(url, folder)).toEqual([]);
  }
  expect(await list(url, 'Trash')).toHaveLength(2);
});

test('changing a message that is gone is never reported as done', async () => {
  const { url, address } = await mailbox();
  await deliver(address, plain('One'));
  await deliver(address, plain('Marked'), { flags: ['\\Deleted'] });
  await deliver(address, plain('In the trash'), { folder: 'Trash' });
  const [{ id }] = await list(url);
  const { uidValidity } = decodePosition(id) as { uidValidity: string };
  // One that never existed, and one that another program has marked for deletion.
  for (const uid of [777, 2]) {
    const path = `${url}/messages/${encodePosition({ folder: 'INBOX', uidValidity, uid })}`;
    for (const body of [
      { read: true },
      { flagged: false },
      { folder: 'INBOX' },
      { read: true, folder: 'INBOX' },
      { folder: 'Trash' },
    ]) {
      expect(await ada('PATCH', path, body), JSON.stringify(body)).toMatchObject(NOT_FOUND);
    }
    expect(await ada('DELETE', path)).toMatchObject(NOT_FOUND);
  }
  const marked = (await sources(address)).find(({ text }) => text.includes('Subject: Marked'));
  expect(marked?.flags).toEqual(['\\Deleted']);
  const [trashed] = await list(url, 'Trash');
  expect((await ada('DELETE', `${url}/messages/${trashed.id}`)).status).toBe(204);
  expect(await ada('DELETE', `${url}/messages/${trashed.id}`)).toMatchObject(NOT_FOUND);
});

test('a message that disappears while it is marked is not found', async () => {
  const { url, address } = await mailbox();
  await deliver(address, plain('One'));
  const [{ id }] = await list(url);
  changeClients(mail.connected.imap, (client) => {
    const add = client.messageFlagsAdd.bind(client);
    vi.spyOn(client, 'messageFlagsAdd').mockImplementation(async (...request) => {
      const result = await add(...request);
      await outside(address, async (other) => {
        await other.mailboxOpen('INBOX');
        await other.messageDelete('1:*');
      });
      return result;
    });
  });
  expect(await ada('PATCH', `${url}/messages/${id}`, { read: true })).toMatchObject(NOT_FOUND);
});

test.each<[string, string[]]>([
  ['usual', []],
  ['old', ['MOVE', 'UIDPLUS']],
])(
  'deleting moves to the trash, and only from there for good, on a server that is %s',
  async (_name, missing) => {
    const { url, address } = await mailbox();
    await deliver(address, plain('Marked'), { flags: ['\\Deleted'] });
    await deliver(address, plain('Stays'));
    await deliver(address, plain('Goes'));
    await deliver(address, plain('In the trash'), { folder: 'Trash' });
    const [{ id }] = await list(url);
    without(...missing);
    expect(await ada('DELETE', `${url}/messages/${id}`)).toEqual({ status: 204, body: undefined });
    const [trashed, other] = await list(url, 'Trash');
    expect([trashed.subject, other.subject]).toEqual(['Goes', 'In the trash']);
    // A second click deletes nothing for good.
    expect(await ada('DELETE', `${url}/messages/${id}`)).toMatchObject(NOT_FOUND);
    expect(await list(url, 'Trash')).toHaveLength(2);
    expect((await ada('DELETE', `${url}/messages/${trashed.id}`)).status).toBe(204);
    expect(await list(url, 'Trash')).toMatchObject([{ subject: 'In the trash' }]);
    expect(await ada('GET', `${url}/messages/${trashed.id}`)).toMatchObject(NOT_FOUND);
    expect(await list(url)).toMatchObject([{ subject: 'Stays' }]);
    // Nothing that somebody else has marked was removed on the way.
    expect((await sources(address)).some(({ text }) => text.includes('Subject: Marked'))).toBe(
      true,
    );
  },
);

test('only people with the right role organise a mailbox', async () => {
  const shared = await mail.assign(space.id, { roomId: space.id });
  const own = await mailbox();
  for (const { address } of [shared, own]) await deliver(address, plain('One'));
  const [{ id }] = await list(shared.url);
  const [mine] = await list(own.url);
  const change = async (who: Call, url: string, messageId: string) => [
    await who('PATCH', `${url}/messages/${messageId}`, { read: true }),
    await who('DELETE', `${url}/messages/${messageId}`),
  ];
  for (const response of await change(space.as('bob'), shared.url, id)) {
    expect(response).toMatchObject({ status: 403, body: { code: 'insufficient_role' } });
  }
  for (const response of await change(space.as('cleo'), own.url, mine.id)) {
    expect(response).toMatchObject({ status: 404, body: { code: 'mailbox_not_found' } });
  }
  for (const response of await change(mail.server, shared.url, id)) {
    expect(response.status).toBe(401);
  }
  expect(await list(shared.url)).toMatchObject([{ id, read: false }]);
  expect(await list(own.url)).toMatchObject([{ id: mine.id, read: false }]);
  expect((await change(space.as('cleo'), shared.url, id)).map(({ status }) => status)).toEqual([
    200, 204,
  ]);
});

/** A server without extensions, with one message and these folders. */
async function onFake(
  folders: string[],
  behaviour: Parameters<typeof fakeServer>[0] extends infer O
    ? NonNullable<O extends { behaviour?: infer B } ? B : never>
    : never = () => false,
) {
  const server = await fakeServer({
    behaviour: (command) => {
      const { name, tag, send } = command;
      if (behaviour(command)) return true;
      if (name === 'LIST') {
        // The question for the root, which is not a folder.
        const isRoot = command.line.endsWith('"" ""');
        for (const folder of isRoot ? ['""'] : folders) {
          const [, flag = '', path] = /^(?:(\\\w+) )?(.+)$/.exec(folder) ?? [];
          send(`* LIST (${flag}) "/" ${path}`);
        }
        send(`${tag} OK Done`);
        return true;
      }
      if (name !== 'UID FETCH') return false;
      const text = 'Subject: One\r\n\r\n';
      send(`* 1 FETCH (UID 7 FLAGS () RFC822.SIZE 20 BODY[HEADER]<0> {${text.length}}\r\n${text})`);
      send(`${tag} OK Done`);
      return true;
    },
  });
  const service = await testMail({
    env: { IMAP_HOST: server.host, IMAP_PORT: String(server.port), MAIL_TLS: 'off' },
    settings: { limitMs: 1_000 },
  });
  const own = await service.space({ ada: 'member' });
  const { url } = await service.assign(own.id, { userId: 'ada' });
  const pathOf = (folder: string) =>
    `${url}/messages/${encodePosition({ folder, uidValidity: '1', uid: 7 })}`;
  const commands = () => server.lines.map((line) => line.split(' ').slice(1).join(' '));
  return {
    call: own.as('ada'),
    path: pathOf('INBOX'),
    pathOf,
    url,
    imap: service.connected.imap,
    changes: () => commands().filter((line) => /STORE|COPY|MOVE|EXPUNGE|CLOSE/.test(line)),
    commands,
    close: async () => {
      await service.close();
      await server.close();
    },
  };
}

test('without a trash folder, nothing is deleted', async () => {
  const fake = await onFake(['INBOX', 'Other']);
  expect(await fake.call('DELETE', fake.path)).toMatchObject({
    status: 404,
    body: {
      code: 'folder_not_found',
      errors: [{ field: 'folder', message: 'The mailbox has no folder with the role trash' }],
    },
  });
  expect(fake.changes()).toEqual([]);
  await fake.close();
});

test('a folder that holds only others cannot be the destination', async () => {
  const fake = await onFake([], ({ name, tag, line, send }) => {
    if (name !== 'LIST' || line.endsWith('"" ""')) return false;
    send('* LIST () "/" INBOX');
    send('* LIST (\\Noselect) "/" Projects');
    send(`${tag} OK Done`);
    return true;
  });
  expect(await fake.call('PATCH', fake.path, { read: true, folder: 'Projects' })).toMatchObject({
    status: 404,
    body: { code: 'folder_not_found' },
  });
  expect(fake.changes()).toEqual([]);
  await fake.close();
});

test('a message that could not be deleted for good does not disappear', async () => {
  const fake = await onFake(['INBOX', 'Trash'], ({ name, tag, send }) => {
    if (name !== 'UID EXPUNGE') return false;
    send(`${tag} NO [NOPERM] Not here`);
    return true;
  });
  changeClients(fake.imap, (client) => void client.capabilities.set('UIDPLUS', true));
  expect(await fake.call('DELETE', fake.pathOf('Trash'))).toMatchObject({
    status: 422,
    body: { code: 'change_refused' },
  });
  expect(fake.changes()).toEqual([
    'UID STORE 7 +FLAGS (\\Deleted)',
    'UID EXPUNGE 7',
    'UID STORE 7 -FLAGS (\\Deleted)',
  ]);
  await fake.close();
});

const expunging = { capabilities: ['UIDPLUS', 'MOVE'] };
const TRASH_MISSING = { status: 404, body: { code: 'folder_not_found' } };

test.each<[string, string[], string, string | null]>([
  ['a guess deep inside', ['INBOX', 'Clients/Bin'], 'Clients/Bin', null],
  ['another one', ['INBOX', 'Film/Deleted'], 'Film/Deleted', null],
  ['one below a folder in the inbox', ['INBOX', 'INBOX/Film/Deleted'], 'INBOX/Film/Deleted', null],
  ['a guess at the top', ['INBOX', 'Bin'], 'Bin', 'Bin'],
  ['a guess below the inbox', ['INBOX', 'INBOX/Trash'], 'INBOX/Trash', 'INBOX/Trash'],
  ['one that is marked', ['INBOX', '\\Trash Clients/Old'], 'Clients/Old', 'Clients/Old'],
  ['one that is marked in capitals', ['INBOX', '\\TRASH Old'], 'Old', 'Old'],
  ['a marked one and a guess', ['INBOX', 'Bin', '\\Trash Clients/Old'], 'Bin', 'Clients/Old'],
])('%s is the trash only if that is certain', async (_name, folders, folder, trash) => {
  const fake = await onFake(folders);
  const { capabilities } = expunging;
  changeClients(fake.imap, (client) => {
    for (const name of capabilities) client.capabilities.set(name, true);
  });
  const listed = await fake.call('GET', `${fake.url}/folders`);
  const roles = Object.fromEntries(
    listed.body.items.map(({ path, role }: { path: string; role: string }) => [path, role]),
  );
  expect(Object.keys(roles).filter((path) => roles[path] === 'trash')).toEqual(
    trash ? [trash] : [],
  );
  const response = await fake.call('DELETE', fake.pathOf(folder));
  const expunged = fake.changes().filter((line) => line.includes('EXPUNGE'));
  if (!trash) {
    expect(response).toMatchObject(TRASH_MISSING);
    expect(fake.changes()).toEqual([]);
  } else if (trash === folder) {
    expect(response.status).toBe(204);
    expect(expunged).toEqual(['UID EXPUNGE 7']);
  } else {
    // This server does not say where the message is, so the answer is an error.
    expect(fake.changes()).toEqual([`UID MOVE 7 ${trash}`]);
  }
  await fake.close();
});

test('when the server cannot copy a message, the original stays as it is', async () => {
  const fake = await onFake(['INBOX', 'Trash'], ({ name, tag, send }) => {
    if (name !== 'UID COPY') return false;
    send(`${tag} NO [OVERQUOTA] Full`);
    return true;
  });
  expect(await fake.call('DELETE', fake.path)).toMatchObject({
    status: 422,
    body: { code: 'change_refused' },
  });
  expect(fake.changes()).toEqual(['UID COPY 7 Trash']);
  await fake.close();
});

test('a change that the server refuses is not reported as done', async () => {
  const fake = await onFake(['INBOX', 'Trash'], ({ name, tag, send }) => {
    if (name !== 'UID STORE') return false;
    send(`${tag} NO [NOPERM] Read-only`);
    return true;
  });
  expect(await fake.call('PATCH', fake.path, { read: true })).toMatchObject({
    status: 422,
    body: { code: 'change_refused' },
  });
  await fake.close();
});

test('a server that is gone in the middle of a move has lost nothing', async () => {
  const fake = await onFake(['INBOX', 'Trash'], ({ name, socket }) => {
    if (name !== 'UID COPY') return false;
    socket.destroy();
    return true;
  });
  expect(await fake.call('DELETE', fake.path)).toMatchObject({
    status: 503,
    body: { code: 'mail_server_unavailable' },
  });
  expect(fake.changes()).toEqual(['UID COPY 7 Trash']);
  await fake.close();
});
