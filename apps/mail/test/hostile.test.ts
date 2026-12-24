import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HttpError } from '@roomtree/service-kit';
import { Tinypool } from 'tinypool';
import { afterEach, expect, test, vi } from 'vitest';
import { encodePosition, encodeReference } from '../src/ids.js';
import { type Command, fakeServer } from './fake-server.js';
import { deliver, outside, plain, type TestOptions, testMail } from './helpers.js';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function mailbox(options?: TestOptions) {
  const mail = await testMail(options);
  cleanups.push(mail.close);
  const space = await mail.space({ ada: 'member' });
  return {
    mail,
    spaceId: space.id,
    ada: space.as('ada'),
    ...(await mail.assign(space.id, { userId: 'ada' })),
  };
}

const HEADER = 'Subject: Hello\r\n\r\n';
const FLAGS = 'UID 1 FLAGS () RFC822.SIZE 9 INTERNALDATE "01-Jan-2026 00:00:00 +0000"';

/** The service with a server that has one message, unless a test answers differently. */
async function onFake(behaviour: (command: Command) => boolean | undefined, limitMs = 1_500) {
  const server = await fakeServer({
    behaviour: (command) => {
      if (behaviour(command)) return true;
      const { name, line, send, tag } = command;
      if (name !== 'FETCH' && name !== 'UID FETCH') return false;
      if (line.includes('BODYSTRUCTURE')) {
        send('* 1 FETCH (UID 1 BODYSTRUCTURE ("TEXT" "PLAIN" NIL NIL NIL "7BIT" 5 1))');
      } else if (line.includes('HEADER')) {
        send(`* 1 FETCH (${FLAGS} BODY[HEADER]<0> {${HEADER.length}}\r\n${HEADER})`);
      } else {
        send('* 1 FETCH (UID 1 BODY[1]<0> {5}\r\nHello)');
      }
      send(`${tag} OK Done`);
      return true;
    },
  });
  cleanups.push(server.close);
  const env = { IMAP_HOST: server.host, IMAP_PORT: String(server.port), MAIL_TLS: 'off' };
  return { server, ...(await mailbox({ env, settings: { limitMs } })) };
}

test('a message that disappears while it is read is not found', async () => {
  let gone = '';
  const { ada, url } = await onFake(({ line, name, send, tag }) => {
    if (!gone || name !== 'UID FETCH' || !line.includes(gone)) return false;
    send(`${tag} OK Nothing`);
    return true;
  });
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  expect(await ada('GET', `${url}/messages/${id}`)).toMatchObject({
    status: 200,
    body: { subject: 'Hello', text: 'Hello' },
  });
  for (gone of ['HEADER', 'BODYSTRUCTURE', 'BODY.PEEK[1]']) {
    expect(await ada('GET', `${url}/messages/${id}`), gone).toMatchObject({
      status: 404,
      body: { code: 'message_not_found' },
    });
  }
});

test('a message deleted a moment ago is not shown as an empty one', async () => {
  // Dovecot still lists it then, with NIL instead of its content.
  let isGone = false;
  const { ada, url } = await onFake(({ line, name, send, tag }) => {
    if (!isGone || !name.endsWith('FETCH') || line.includes('BODYSTRUCTURE')) return false;
    const part = line.includes('HEADER') ? 'HEADER' : '1';
    send(`* 1 FETCH (${FLAGS} BODY[${part}]<0> NIL)`);
    send(`${tag} OK Done`);
    return true;
  });
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  isGone = true;
  expect((await ada('GET', `${url}/messages?folder=INBOX`)).body.items).toEqual([]);
  expect((await ada('GET', `${url}/messages/${id}`)).status).toBe(404);
});

test('content that disappears while it is read ends with an error', async () => {
  let answers = 0;
  let answersUntilGone = 1;
  const chunk = 'x'.repeat(256 * 1024);
  const { ada, url } = await onFake(({ line, name, send, tag }) => {
    if (name !== 'UID FETCH') return false;
    if (line.includes('BODYSTRUCTURE')) {
      const type = '"TEXT" "PLAIN" ("NAME" "a.txt")';
      send(`* 1 FETCH (UID 1 BODYSTRUCTURE (${type} NIL NIL "7BIT" 1000000 1))`);
    } else if (line.includes('PEEK[1]')) {
      answers += 1;
      const content = answers > answersUntilGone ? 'NIL' : `{${chunk.length}}\r\n${chunk}`;
      send(`* 1 FETCH (UID 1 BODY[1]<${(answers - 1) * chunk.length}> ${content})`);
    } else {
      return false;
    }
    send(`${tag} OK Done`);
    return true;
  });
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  const response = await ada.raw(`${url}/messages/${id}/attachments/1`);
  expect(response.status).toBe(200);
  await expect(response.arrayBuffer().then((all) => all.byteLength)).rejects.toThrow();
  // Before the first part, there is still time for a proper answer.
  answersUntilGone = 0;
  expect((await ada('GET', `${url}/messages/${id}/attachments/1`)).status).toBe(404);
});

test('attachments of every size are complete', async () => {
  const { ada, url, address } = await mailbox();
  const chunk = 256 * 1024;
  for (const size of [0, 1, chunk - 1, chunk, chunk + 1, 2 * chunk]) {
    const text = 'x'.repeat(size);
    const start = 'Content-Type: multipart/mixed; boundary=a\n\n--a\n\nHello\n--a\n';
    const type = 'Content-Type: application/x-test; name=a\n\n';
    await deliver(address, `${start}${type}${text}\n--a--\n`);
    const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX&limit=1`)).body.items;
    const response = await ada.raw(`${url}/messages/${id}/attachments/2`);
    expect((await response.text()).length, String(size)).toBe(size);
  }
});

test('a folder that is numbered anew between two commands never shows another message', async () => {
  let opened = 0;
  let changeAt = Number.POSITIVE_INFINITY;
  const { ada, url } = await onFake(({ name, send, tag }) => {
    if (name !== 'EXAMINE') return false;
    opened += 1;
    send('* 1 EXISTS');
    send(`* OK [UIDVALIDITY ${opened >= changeAt ? 2 : 1}] `);
    send(`${tag} OK Done`);
    return true;
  });
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  // Between finding the messages of a list and loading them.
  changeAt = opened + 2;
  expect((await ada('GET', `${url}/messages?folder=INBOX`)).body.items).toEqual([]);
  expect(opened).toBe(changeAt);
  // Between the header and the text.
  changeAt = opened + 2;
  expect(await ada('GET', `${url}/messages/${id}`)).toMatchObject({
    status: 404,
    body: { code: 'message_not_found' },
  });
  expect(opened).toBe(changeAt);
});

test('a server that answers nonsense gets a clear error, and the next request works', async () => {
  let answer: ((command: Command) => void) | undefined;
  const { ada, url, server } = await onFake((command) => {
    if (!answer || !['UID FETCH', 'FETCH'].includes(command.name)) return false;
    answer(command);
    return true;
  });
  const nonsense: Record<string, (command: Command) => void> = {
    silence: () => {},
    closed: ({ socket }) => socket.destroy(),
    'half an answer': ({ send, socket }) => {
      send('* 1 FETCH (UID 1 BODY[HEADER]<0> {100}\r\nSubj');
      socket.end();
    },
    'an endless line': ({ socket }) => {
      const more = () => {
        while (!socket.destroyed && socket.write('x'.repeat(65_536)));
      };
      socket.on('drain', more);
      more();
    },
    'an endless literal': ({ send }) => send('* 1 FETCH (UID 1 BODY[HEADER]<0> {99999999999}'),
    refused: ({ send, tag }) => send(`${tag} BAD secret text`),
  };
  for (const [name, behaviour] of Object.entries(nonsense)) {
    answer = behaviour;
    const started = performance.now();
    const { status, body } = await ada('GET', `${url}/messages?folder=INBOX`);
    expect([status, body.code], name).toEqual([503, 'mail_server_unavailable']);
    expect(performance.now() - started, name).toBeLessThan(4_000);
    answer = undefined;
    expect((await ada('GET', `${url}/messages?folder=INBOX`)).status, `after ${name}`).toBe(200);
    expect(server.open(), name).toBeLessThanOrEqual(2);
  }
});

test('a server that refuses to search does not look like an empty folder', async () => {
  const { ada, url } = await onFake(({ name, send, tag }) => {
    if (!name.endsWith('SEARCH')) return false;
    send(`${tag} NO Not today`);
    return true;
  });
  expect(await ada('GET', `${url}/messages?folder=INBOX&q=x`)).toMatchObject({
    status: 503,
    body: { code: 'mail_server_unavailable' },
  });
});

test('a folder that cannot be opened does not hide the messages in the others', async () => {
  let answer = 'NO [NONEXISTENT] secret text';
  let refused = 'EXAMINE';
  let isLast = true;
  let has = true;
  let isOdd = false;
  const { mail, ada, id, url } = await onFake(({ name, line, send, tag }) => {
    if (name === 'LIST') {
      const folders = isLast ? ['INBOX', 'Odd'] : ['Odd', 'INBOX'];
      for (const folder of folders) send(`* LIST () "/" ${folder}`);
    } else if (name === 'EXAMINE') {
      isOdd = line.includes('Odd');
      if (!isOdd || refused !== name) return false;
      send(`${tag} ${answer}`);
      return true;
    } else if (name === 'UID SEARCH') {
      if (isOdd) {
        send(`${tag} ${answer}`);
        return true;
      }
      send(has ? '* SEARCH 1' : '* SEARCH');
    } else if (name === 'UID FETCH') {
      const header = 'Subject: Here\r\nMessage-ID: <here@example.com>\r\n\r\n';
      send(`* 1 FETCH (${FLAGS} BODY[HEADER]<0> {${header.length}}\r\n${header})`);
    } else {
      return false;
    }
    send(`${tag} OK Done`);
    return true;
  });
  const reference = encodeReference(id, '<here@example.com>') ?? '';
  const find = () => ada('GET', `/v1/messages?ids=${reference}`);
  const found = { status: 200, body: { items: [{ subject: 'Here' }], unavailable: [] } };
  for (isLast of [true, false]) {
    for (answer of ['NO [NONEXISTENT] x', 'NO [NOPERM] x', 'NO [INUSE] x', 'NO x', 'BAD x']) {
      for (refused of ['EXAMINE', 'UID SEARCH']) {
        expect(await find(), `${refused} ${answer}`).toMatchObject(found);
      }
    }
  }
  // Not there, or possibly in the folder that is closed for the moment.
  has = false;
  refused = 'EXAMINE';
  for (answer of ['NO [NONEXISTENT] x', 'NO [NOPERM] x']) {
    expect((await find()).body, answer).toEqual({ items: [], unavailable: [] });
  }
  for (answer of ['NO [INUSE] x', 'NO x', 'BAD x']) {
    expect((await find()).body, answer).toEqual({ items: [], unavailable: [reference] });
  }
  refused = 'UID SEARCH';
  expect((await find()).body).toEqual({ items: [], unavailable: [reference] });
  // Asked for by its name, it is still an error.
  answer = 'NO [NOPERM] x';
  refused = 'EXAMINE';
  expect((await ada('GET', `${url}/messages?folder=Odd`)).body.code).toBe('folder_not_found');
  expect(mail.logs.join('')).not.toContain('secret');
});

test('one mailbox whose server hangs does not hold up the others', async () => {
  let isStuck = false;
  const stuck = new Set<Command>();
  const { mail, ada, url } = await onFake((command) => {
    if (command.name !== 'EXAMINE' || !isStuck) return false;
    stuck.add(command);
    return true;
  }, 20_000);
  const other = await mail.space({ bob: 'member' });
  const second = await mail.assign(other.id, { userId: 'bob' });
  isStuck = true;
  let ended = 0;
  const waiting = Array.from({ length: 20 }, () =>
    ada('GET', `${url}/messages?folder=INBOX`).finally(() => {
      ended += 1;
    }),
  );
  await vi.waitFor(() => expect(stuck.size).toBe(2), 10_000);
  expect((await other.as('bob')('GET', `${second.url}/folders`)).status).toBe(200);
  expect(ended).toBe(0);
  // Never more connections than two for a mailbox.
  expect(stuck.size).toBe(2);
  isStuck = false;
  for (const { socket } of stuck) socket.destroy();
  const statuses = (await Promise.all(waiting)).map(({ status }) => status);
  expect(statuses.toSorted()).toEqual([...Array(18).fill(200), 503, 503]);
});

test('mailboxes whose headers never arrive hold up the lists of others only shortly', async () => {
  let isStuck = false;
  const stuck = new Set<Command>();
  const { mail, ada, url, spaceId } = await onFake((command) => {
    if (!command.name.endsWith('FETCH') || !command.line.includes('HEADER') || !isStuck)
      return false;
    stuck.add(command);
    return true;
  }, 20_000);
  const others = await Promise.all(
    Array.from({ length: 8 }, () => mail.assign(spaceId, { userId: 'ada' })),
  );
  isStuck = true;
  let ended = 0;
  const waiting = others.flatMap((box) =>
    [1, 2].map(() =>
      ada('GET', `${box.url}/messages?folder=INBOX`).finally(() => {
        ended += 1;
      }),
    ),
  );
  await vi.waitFor(() => expect(stuck.size).toBe(16), 10_000);
  isStuck = false;
  expect((await ada('GET', `${url}/messages?folder=INBOX`)).status).toBe(200);
  expect(ended).toBe(0);
  for (const { socket } of stuck) socket.destroy();
  expect(new Set((await Promise.all(waiting)).map(({ status }) => status))).toEqual(new Set([503]));
});

test('waiting for room is not blamed on the mail server, and keeps no connection', async () => {
  const { mail, ada, url } = await onFake(() => false);
  vi.spyOn(mail.connected.reader, 'whenRoomForHeaders').mockImplementation(async () => {
    // Longer than the limit for the mail server.
    await sleep(2_000);
    throw new HttpError('service_unavailable');
  });
  const lists = [1, 2, 3].map(() => ada('GET', `${url}/messages?folder=INBOX`));
  await sleep(300);
  expect((await ada('GET', `${url}/folders`)).status).toBe(200);
  for (const { status, body } of await Promise.all(lists)) {
    expect([status, body.code]).toEqual([503, 'service_unavailable']);
  }
});

test('a mistake of ours is not blamed on the mail server', async () => {
  const { mail, ada, url } = await onFake(() => false);
  const spy = vi
    .spyOn(Tinypool.prototype, 'run')
    .mockRejectedValue(new DOMException('ada@example.com', 'DataCloneError'));
  mail.logs.length = 0;
  const { status, body } = await ada('GET', `${url}/messages?folder=INBOX`);
  spy.mockRestore();
  expect([status, body.code]).toEqual([500, 'internal_error']);
  const log = mail.logs.join('');
  expect(log).toContain('Parsing a message failed: DataCloneError');
  expect(log).not.toContain('ada@example.com');
  expect((await ada('GET', `${url}/messages?folder=INBOX`)).status).toBe(200);
});

test('a message above the limit is refused, and its attachments are still there', async () => {
  const { ada, url, address } = await mailbox({ env: { MAX_MESSAGE_BYTES: '100000' } });
  const big = 'x'.repeat(70);
  await deliver(address, plain('Too much', `${big}\n`.repeat(2_000)));
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  expect(await ada('GET', `${url}/messages/${id}`)).toMatchObject({
    status: 422,
    body: { code: 'message_too_large' },
  });
  // The limit is for the text, not for what is attached to it.
  await deliver(
    address,
    [
      'Subject: Attached',
      'Content-Type: multipart/mixed; boundary=a',
      '',
      '--a',
      '',
      'short',
      '--a',
      'Content-Disposition: attachment; filename=x.txt',
      '',
      `${big}\n`.repeat(2_000),
      '--a--',
    ].join('\n'),
  );
  const [attached] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  const { status, body } = await ada('GET', `${url}/messages/${attached.id}`);
  expect([status, body.text, body.attachments.length]).toEqual([200, 'short', 1]);
});

test('thousands of parts and deep nesting are read or refused, never an error of ours', async () => {
  const { ada, url, address } = await mailbox();
  const parts = (count: number) =>
    `Content-Type: multipart/mixed; boundary=a\n\n${'--a\n\nx\n'.repeat(count)}--a--\n`;
  const nested = (depth: number) =>
    Array.from(
      { length: depth },
      (_, n) => `Content-Type: multipart/mixed; boundary=b${n}\n\n--b${n}\n`,
    ).join('');
  const letters = (depth: number) => 'Content-Type: message/rfc822\n\n'.repeat(depth);
  for (const message of [
    parts(1_000),
    parts(20_000),
    nested(50),
    nested(2_000),
    letters(50),
    letters(2_000),
    '',
    '\n\n\n',
    'Content-Type: multipart/mixed\n\nno boundary',
    'Content-Type: /;;=\n\nx',
    `Subject: ${'x'.repeat(200_000)}\n\nlong header`,
  ]) {
    if (message === '') continue;
    await deliver(address, message);
    const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX&limit=1`)).body.items;
    const started = performance.now();
    const { status, body } = await ada('GET', `${url}/messages/${id}`);
    const name = message.slice(0, 60);
    expect(status === 200 || body.code === 'message_too_large', `${name}: ${status}`).toBe(true);
    expect(performance.now() - started, name).toBeLessThan(10_000);
  }
}, 60_000);

test('a message with more than a thousand attachments is refused', async () => {
  const { ada, url, address } = await mailbox();
  for (const count of [1_000, 1_001]) {
    const parts = '--a\nContent-Type: image/png\n\nx\n'.repeat(count);
    await deliver(address, `Content-Type: multipart/mixed; boundary=a\n\n${parts}--a--\n`);
    const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX&limit=1`)).body.items;
    const { status, body } = await ada('GET', `${url}/messages/${id}`);
    expect(body.code ?? body.attachments.length).toBe(count > 1_000 ? 'message_too_large' : count);
    expect(status).toBe(count > 1_000 ? 422 : 200);
  }
}, 60_000);

test('a large attachment is streamed, and a slow reader holds no connection', async () => {
  const { mail, ada, url, address } = await mailbox();
  const content = randomBytes(40 * 1024 * 1024);
  const base64 = content.toString('base64').replace(/.{76}/g, '$&\r\n');
  await deliver(
    address,
    Buffer.from(
      `Content-Type: application/zip; name=a.zip\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64}\r\n`,
    ),
  );
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  const path = `${url}/messages/${id}/attachments/1`;
  const before = process.memoryUsage().arrayBuffers;
  const slow = await Promise.all(Array.from({ length: 10 }, () => ada.raw(path)));
  await sleep(1_000);
  // Ten downloads of 40 MB that nobody reads.
  expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(60 * 1024 * 1024);
  expect((await ada('GET', `${url}/folders`)).status).toBe(200);
  await Promise.all(slow.map((response) => response.body?.cancel()));

  const loaded = Buffer.from(await (await ada.raw(path)).arrayBuffer());
  expect(loaded.equals(content)).toBe(true);
  expect(mail.logs.some((line) => JSON.parse(line).level >= 50)).toBe(false);
}, 60_000);

test('a download ends broken, not short, when the message disappears', async () => {
  const { ada, url, address } = await mailbox();
  const text = `${'x'.repeat(70)}\n`.repeat(200_000);
  await deliver(address, `Content-Type: text/plain; name=a.txt\n\n${text}`);
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  const response = await ada.raw(`${url}/messages/${id}/attachments/1`);
  expect(response.status).toBe(200);
  await outside(address, async (client) => {
    await client.mailboxOpen('INBOX');
    await client.messageDelete('1:*');
  });
  await expect(response.arrayBuffer().then((all) => all.byteLength)).rejects.toThrow();
});

test('a download ends broken soon after access is gone', async () => {
  const { mail, ada, url, address, spaceId } = await mailbox();
  const text = `${'x'.repeat(70)}\n`.repeat(300_000);
  await deliver(address, `Content-Type: text/plain; name=a.txt\n\n${text}`);
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  const path = `${url}/messages/${id}/attachments/1`;
  const block = (disabled: boolean) =>
    mail.server('PUT', '/v1/users/ada', { name: 'ada', disabled });
  const setRole = (role: string) =>
    mail.server('PUT', `/v1/rooms/${spaceId}/members/ada`, { role });
  const ways: Record<string, [() => Promise<unknown>, () => Promise<unknown>]> = {
    nothing: [async () => {}, async () => {}],
    blocked: [() => block(true), () => block(false)],
    removed: [
      () => mail.server('DELETE', `/v1/rooms/${spaceId}/members/ada`),
      () => setRole('member'),
    ],
    deleted: [() => mail.server('DELETE', url), async () => {}],
  };
  // Not for every part, because each check asks the databases.
  const unnoticed = await ada.raw(path);
  await block(true);
  expect((await unnoticed.arrayBuffer()).byteLength).toBe(300_000 * 72);
  await block(false);
  for (const [name, [take, giveBack]] of Object.entries(ways)) {
    const response = await ada.raw(path);
    expect(response.status, name).toBe(200);
    await take();
    const now = performance.now.bind(performance);
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + 10_000);
    const ending = await response.arrayBuffer().then(
      (all) => all.byteLength,
      () => 'broken',
    );
    clock.mockRestore();
    // The mail server counts two characters for the end of a line.
    expect(ending, name).toBe(name === 'nothing' ? 300_000 * 72 : 'broken');
    await giveBack();
  }
}, 60_000);

test('a number that no message can have is refused before the mail server sees it', async () => {
  const { ada, url, server } = await onFake(() => false);
  const [{ id }] = (await ada('GET', `${url}/messages?folder=INBOX`)).body.items;
  expect((await ada('GET', `${url}/messages/${id}`)).status).toBe(200);
  const before = server.lines.length;
  for (const uid of [0, 4_294_967_296, 9_999_999_999]) {
    const wrong = encodePosition({ folder: 'INBOX', uidValidity: '1', uid });
    expect(await ada('GET', `${url}/messages/${wrong}`), String(uid)).toMatchObject({
      status: 404,
      body: { code: 'message_not_found' },
    });
    expect(server.lines).toHaveLength(before);
    const page = await ada('GET', `${url}/messages?folder=INBOX&cursor=${wrong}`);
    expect([page.status, page.body.code], String(uid)).toEqual([400, 'validation_failed']);
    server.lines.length = before;
  }
  const highest = encodePosition({ folder: 'INBOX', uidValidity: '1', uid: 4_294_967_295 });
  await ada('GET', `${url}/messages/${highest}`);
  expect(server.lines.some((line) => line.includes('FETCH 4294967295'))).toBe(true);
});

test('long lists of recipients stay small in the answer', async () => {
  const { mail, ada, url, address } = await mailbox();
  const { reader } = mail.connected;
  const recipients = `${'a@b.c,'.repeat(12)}\r\n `.repeat(860);
  await outside(address, async (client) => {
    for (let index = 0; index < 60; index += 1) {
      const text = `Message-ID: <${index}@x.y>\r\nSubject: ${index}\r\nTo: ${recipients}\r\n\r\nhi`;
      await client.append('INBOX', Buffer.from(text));
    }
  });
  const rooms = vi.spyOn(reader, 'whenRoomForHeaders');
  const parsed = vi.spyOn(reader, 'headers');
  const response = await ada.raw(`${url}/messages?folder=INBOX&limit=55`);
  const text = await response.text();
  // In parts, each of which waits for its turn.
  expect(parsed.mock.calls.map(([headers]) => headers.length)).toEqual([50, 5]);
  expect(rooms).toHaveBeenCalledTimes(2);
  expect(text.length).toBeLessThan(55 * 5_000);
  const { items, nextCursor } = JSON.parse(text);
  expect(items.map(({ subject }: { subject: string }) => subject)).toEqual(
    Array.from({ length: 55 }, (_, index) => String(59 - index)),
  );
  expect(items[0]).toMatchObject({ incomplete: ['to'] });
  expect(items[0].to).toHaveLength(100);
  const next = await ada('GET', `${url}/messages?folder=INBOX&limit=55&cursor=${nextCursor}`);
  expect(next.body.items.map(({ subject }: { subject: string }) => subject)).toEqual([
    '4',
    '3',
    '2',
    '1',
    '0',
  ]);
  const one = (await ada('GET', `${url}/messages/${items[0].id}`)).body;
  expect([one.to.length, one.incomplete]).toEqual([100, ['to']]);
}, 60_000);
