import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { collectGarbage } from '@roomtree/testing';
import PostalMime from 'postal-mime';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { sha256, type TestDrive, testDrive } from '../../drive/test/helpers.js';
import { createDrive } from '../src/drive.js';
import { sends } from '../src/schema.js';
import { type DriveBehaviour, type FakeDrive, fakeDrive } from './fake-drive.js';
import { fakeSmtp } from './fake-smtp.js';
import {
  type Call,
  changeClients,
  deliver,
  sources,
  type TestMail,
  type TestOptions,
  testMail,
} from './helpers.js';

const MB = 1024 * 1024;
const MAX_FILE_BYTES = 8 * MB;

let drive: TestDrive;
let between: FakeDrive;
let smtp: Awaited<ReturnType<typeof fakeSmtp>>;
let mail: TestMail;
let at: Awaited<ReturnType<typeof place>>;

const service = (options: TestOptions = {}) =>
  testMail({
    installation: drive.installation,
    ...options,
    env: {
      DRIVE_URL: between.url,
      SMTP_HOST: smtp.host,
      SMTP_PORT: String(smtp.port),
      ...options.env,
    },
    smtp: { tls: 'off' },
    drive: { answerMs: 2_000, contentMs: 6_000, ...options.drive },
  });

/** A space in which Ada has a mailbox, and Cleo can only read. */
async function place(service: TestMail) {
  const space = await service.space({ ada: 'member', ben: 'member', cleo: 'viewer' });
  const mailboxOf = async (userId: string) => {
    const mailbox = await service.assign(space.id, { userId });
    const call = space.as(userId);
    const send = (body: object = {}) => call('POST', `${mailbox.url}/messages`, email(body));
    return { ...mailbox, call, send };
  };
  const [ada, cleo] = await Promise.all([mailboxOf('ada'), mailboxOf('cleo')]);
  const inDrive = (userId: string) => drive.person(userId, space.externalId);
  const upload = async (content: string | Buffer, input: object = {}, userId = 'ada') => {
    const file = await drive.upload(inDrive(userId), space.room, content, input);
    return { type: 'drive.file', id: file.id as string };
  };
  const files = async (room = space.room) =>
    (await inDrive('ada')('GET', `/v1/rooms/${room}/files`)).body.items;
  return { ...space, ada, cleo, inDrive, upload, files };
}

beforeAll(async () => {
  drive = await testDrive({ env: { MAX_FILE_BYTES: String(MAX_FILE_BYTES) } });
  [between, smtp] = await Promise.all([fakeDrive(drive.origin), fakeSmtp()]);
  mail = await service();
  at = await place(mail);
});
afterAll(async () => {
  await mail.close();
  await Promise.all([drive.close(), between.close(), smtp.close()]);
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  between.state.behaviour = () => false;
  between.state.requests.length = 0;
  smtp.state.received.length = 0;
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

/** The service with other settings, next to the same drive. */
async function other(options: TestOptions) {
  const started = await service(options);
  cleanups.push(started.close);
  return { ...started, at: await place(started) };
}

const email = (body: object = {}) => ({
  clientId: randomUUID(),
  to: [{ address: 'bob@example.test' }],
  subject: 'Hello',
  text: 'Hi Bob',
  ...body,
});

const received = async (index = 0) =>
  PostalMime.parse(Buffer.from(smtp.state.received[index]?.text ?? '', 'latin1'));

/** Does something to the requests for the content of a file, and leaves the others alone. */
const onContent =
  (behaviour: DriveBehaviour, method = 'GET'): DriveBehaviour =>
  (request, ...rest) =>
    request.method === method && request.url.endsWith('/content') && behaviour(request, ...rest);

/** What must hold after a message was refused: nobody got it, and its `clientId` is free. */
async function notSent(service = mail) {
  expect(smtp.state.received).toEqual([]);
  expect(await service.db.select().from(sends)).toEqual([]);
}

test('files from drive are sent as real attachments', async () => {
  const content = randomBytes(300_000);
  const files = [
    await at.upload(content, { name: 'Umowa "ł".pdf', contentType: 'application/pdf' }),
    await at.upload('zażółć', { name: 'notes.txt', contentType: 'text/plain; charset=utf-8' }),
    await at.upload('', { name: 'empty.bin' }),
  ];
  const body = email({ attachments: files });
  const sent = await at.ada.call('POST', `${at.ada.url}/messages`, body);
  expect(sent).toMatchObject({ status: 201, body: { state: 'sent', savedToSent: true } });
  const { attachments, text } = await received();
  expect(text?.trim()).toBe('Hi Bob');
  expect(
    attachments.map(({ filename, mimeType, disposition }) => [filename, mimeType, disposition]),
  ).toEqual([
    ['Umowa "ł".pdf', 'application/pdf', 'attachment'],
    ['notes.txt', 'text/plain', 'attachment'],
    ['empty.bin', 'application/octet-stream', 'attachment'],
  ]);
  const contents = attachments.map((item) => Buffer.from(item.content as ArrayBuffer));
  expect(contents[0]?.equals(content)).toBe(true);
  expect(contents.slice(1).map(String)).toEqual(['zażółć', '']);
  const [copy] = await sources(at.ada.address, 'Sent');
  expect(copy?.text).toContain('notes.txt');

  // A repeated request needs no drive any more.
  await at.inDrive('ada')('DELETE', `/v1/files/${files[0]?.id}`);
  between.state.requests.length = 0;
  const again = await at.ada.call('POST', `${at.ada.url}/messages`, body);
  expect(again).toMatchObject({ status: 200, body: { state: 'sent' } });
  expect(between.state.requests).toEqual([]);
  expect(smtp.state.received).toHaveLength(1);
});

test('a forwarded message can have files from drive too', async () => {
  await deliver(at.ada.address, message('from-bob.txt', 'From Bob'));
  const { id } = await latest();
  const attachments = [await at.upload('From drive', { name: 'from-drive.txt' })];
  expect((await at.ada.send({ forwards: id, attachments })).status).toBe(201);
  const names = (await received()).attachments.map(({ filename }) => filename);
  expect(names).toEqual(['from-bob.txt', 'from-drive.txt']);
});

test('the same clientId with other files is another message', async () => {
  const [first, second] = [await at.upload('1'), await at.upload('2')];
  const body = email({ attachments: [first] });
  const send = (changes: object = {}) => at.ada.send({ ...body, ...changes });
  expect((await send()).status).toBe(201);
  for (const attachments of [[second], [first, second], []]) {
    expect(await send({ attachments })).toMatchObject({
      status: 409,
      body: { code: 'client_id_conflict' },
    });
  }
  expect((await send()).status).toBe(200);
  expect(smtp.state.received).toHaveLength(1);
});

test('a file that the person cannot attach is refused before anything is sent', async () => {
  await mail.db.delete(sends);
  const good = await at.upload('good');
  const ben = at.as('ben');
  const elsewhere = await place(mail);
  const [privateRoom, gone] = [
    await ben('POST', `/v1/rooms/${at.id}/children`, { name: 'Private', isPrivate: true }),
    await at.upload('gone'),
  ];
  const hidden = await drive.upload(at.inDrive('ben'), privateRoom.body.id, 'secret');
  await at.inDrive('ada')('DELETE', `/v1/files/${gone.id}`);
  const unfinished = await at.inDrive('ada')('POST', `/v1/rooms/${at.room}/files`, {
    name: 'a.txt',
    size: 1,
  });
  const bad = [
    { type: 'drive.file', id: hidden.id },
    { type: 'drive.file', id: (await elsewhere.upload('other space')).id },
    { type: 'drive.file', id: unfinished.body.id },
    gone,
    { type: 'drive.file', id: randomUUID() },
    { type: 'drive.file', id: 'no-uuid' },
    { type: 'drive.file', id: `${good.id},${good.id}` },
    { type: 'drive.file', id: ','.repeat(150) },
    { type: 'drive.file', id: '../rooms' },
    { type: 'drive.folder', id: good.id },
    { type: 'chat.message', id: good.id },
  ];
  for (const attachment of bad) {
    const body = { attachments: [good, attachment] };
    expect(await at.ada.send(body), JSON.stringify(attachment)).toMatchObject({
      status: 422,
      body: {
        code: 'attachment_unavailable',
        errors: [{ field: 'attachments.1', message: expect.any(String) }],
      },
    });
  }
  expect(between.state.requests.filter(({ url }) => !url.startsWith('/v1/files?ids='))).toEqual([]);
  await notSent();
  expect((await at.ada.send({ attachments: [good, good] })).body.code).toBe('validation_failed');
  expect((await at.ada.send({ attachments: [{ path: '/etc/passwd' }] })).status).toBe(400);
});

test('the same file is not attached twice, however its ID is written', async () => {
  const file = await at.upload('once');
  const answer = await at.ada.send({ attachments: [file, { ...file, id: file.id.toUpperCase() }] });
  expect(answer).toMatchObject({ status: 400 });
  expect(JSON.stringify(answer.body.errors)).toContain('attached twice');
});

test('a reader of a room can attach its files', async () => {
  const file = await at.upload('For everyone');
  expect(await at.cleo.send({ attachments: [file] })).toMatchObject({ status: 201 });
});

test('a file that disappears after it was checked stops the message', async () => {
  await mail.db.delete(sends);
  const file = await at.upload('soon gone');
  between.state.behaviour = onContent((_request, _response, forward) => {
    void at
      .inDrive('ada')('DELETE', `/v1/files/${file.id}`)
      .then(() => forward());
    return true;
  });
  const attachments = [await at.upload('still there'), file];
  expect(await at.ada.send({ attachments })).toMatchObject({
    status: 422,
    body: { code: 'attachment_unavailable', errors: [{ field: 'attachments.1' }] },
  });
  await notSent();
});

test('content that is cut short, too long or changed on the way is never sent', async () => {
  await mail.db.delete(sends);
  const content = randomBytes(200_000);
  const file = await at.upload(content);
  const type = { 'content-type': 'application/octet-stream' };
  const changed = Buffer.from(content);
  changed[100_000] = (changed[100_000] ?? 0) ^ 1;
  const ways: Record<string, DriveBehaviour> = {
    'a lost connection': (_request, response) => {
      response.writeHead(200, { ...type, 'content-length': content.length });
      response.write(content.subarray(0, 100_000), () => setTimeout(() => response.destroy(), 50));
      return true;
    },
    'an end that looks regular': (_request, response) => {
      response.writeHead(200, type).end(content.subarray(0, 100_000));
      return true;
    },
    'no content at all': (_request, response) => {
      response.writeHead(200, type).end();
      return true;
    },
    'too much content': (_request, response) => {
      response.writeHead(200, type).end(Buffer.concat([content, content]));
      return true;
    },
    'other content': (_request, response) => {
      response.writeHead(200, type).end(changed);
      return true;
    },
  };
  for (const [way, behaviour] of Object.entries(ways)) {
    between.state.behaviour = onContent(behaviour);
    expect(await at.ada.send({ attachments: [file] }), way).toMatchObject({
      status: 503,
      body: { code: 'drive_unavailable' },
    });
  }
  await notSent();
});

test('files that can never fit are not loaded, and the limit counts their encoded size', async () => {
  const small = await other({ env: { MAX_MESSAGE_BYTES: '100000' } });
  // Without its line breaks, it would be small enough.
  const big = await small.at.upload(Buffer.alloc(74_000));
  const tooMany = [
    await small.at.upload(Buffer.alloc(40_000)),
    await small.at.upload(Buffer.alloc(35_000)),
  ];
  for (const attachments of [[big], tooMany]) {
    expect(await small.at.ada.send({ attachments })).toMatchObject({
      status: 422,
      body: { code: 'message_too_large' },
    });
  }
  expect(between.state.requests.filter(({ url }) => url.endsWith('/content'))).toEqual([]);
  await notSent(small);
  const fits = await small.at.upload(Buffer.alloc(70_000));
  expect((await small.at.ada.send({ attachments: [fits] })).status).toBe(201);
});

test('content that is larger than announced does not fill the memory', async () => {
  const small = await other({ env: { MAX_MESSAGE_BYTES: '1000000' } });
  const file = await small.at.upload('small');
  let sent = 0;
  let isClosed = false;
  between.state.behaviour = onContent((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    const more = () => {
      while (!response.destroyed && sent < 200 * MB) {
        sent += MB;
        if (!response.write(Buffer.alloc(MB))) return void response.once('drain', more);
      }
      response.end();
    };
    response.on('close', () => {
      isClosed = true;
    });
    more();
    return true;
  });
  const answer = await small.at.ada.send({ attachments: [file] });
  expect(answer.status).toBeGreaterThanOrEqual(422);
  expect(sent).toBeLessThan(50 * MB);
  // Otherwise the connection would stay open for the rest.
  await expect.poll(() => isClosed).toBe(true);
  await notSent(small);
});

test('the type of a file cannot break the message', async () => {
  const attachments = [
    await at.upload('Subject: inner\r\n\r\nHi', { name: 'a.eml', contentType: 'Message/RFC822' }),
    await at.upload('b', { name: 'b', contentType: 'MULTIPART/mixed; boundary=x' }),
    await at.upload('c', {
      name: 'c.txt',
      contentType: 'text/plain; format=x; charset=ISO-8859-2',
    }),
  ];
  expect((await at.ada.send({ attachments })).status).toBe(201);
  const source = smtp.state.received[0]?.text ?? '';
  expect(source).not.toMatch(/content-type: message|boundary="?x|format=/i);
  const parsed = (await received()).attachments;
  expect(parsed.map(({ filename, mimeType }) => [filename, mimeType])).toEqual([
    ['a.eml', 'application/octet-stream'],
    ['b', 'application/octet-stream'],
    ['c.txt', 'text/plain'],
  ]);
  // Without it, a reader would guess, and get the letters wrong.
  expect(source).toMatch(/text\/plain; charset=ISO-8859-2/);
});

test('drive gets the token of the person, and nobody else does', async () => {
  const stranger = await fakeDrive(drive.origin);
  cleanups.push(stranger.close);
  const file = await at.upload('Hello');
  await at.ada.send({ attachments: [file] });
  const headers = between.state.requests.map((request) => request.headers);
  expect(headers).toHaveLength(2);
  for (const { authorization, 'x-roomtree-key': key } of headers) {
    expect(authorization).toMatch(/^Bearer ey/);
    expect(key).toBeUndefined();
  }
  await mail.db.delete(sends);
  smtp.state.received.length = 0;
  await deliver(at.ada.address, message('a.txt', 'Hello'));
  const { url } = await attachment();

  const redirect: DriveBehaviour = ({ url }, response) => {
    response.writeHead(307, { location: stranger.url + url }).end();
    return true;
  };
  const isList: DriveBehaviour = (request, ...rest) =>
    request.url.startsWith('/v1/files?') && redirect(request, ...rest);
  for (const behaviour of [isList, onContent(redirect)]) {
    between.state.behaviour = behaviour;
    expect(await at.ada.send({ attachments: [file] })).toMatchObject({
      status: 503,
      body: { code: 'drive_unavailable' },
    });
  }
  for (const behaviour of [redirect, onContent(redirect, 'PUT')]) {
    between.state.behaviour = behaviour;
    expect(await at.ada.call('POST', `${url}/save`, { roomId: at.room })).toMatchObject({
      status: 503,
      body: { code: 'drive_unavailable' },
    });
  }
  expect(stranger.state.requests).toEqual([]);
  await notSent();
});

test('no address from a response is used', async () => {
  const stranger = await fakeDrive(drive.origin);
  cleanups.push(stranger.close);
  const file = await at.upload('Hello');
  between.state.behaviour = ({ url }, response, forward) => {
    if (!url.startsWith('/v1/files?')) return false;
    forward(async (answer) => {
      const text = Buffer.concat(await answer.toArray()).toString();
      const changed = text.replaceAll('https://drive.example.com', stranger.url);
      response.writeHead(200, { 'content-type': 'application/json' }).end(changed);
    });
    return true;
  };
  expect((await at.ada.send({ attachments: [file] })).status).toBe(201);
  expect(stranger.state.requests).toEqual([]);
  expect(between.state.requests.map(({ url }) => url)).toEqual([
    `/v1/files?ids=${file.id}`,
    `/v1/files/${file.id}/content`,
  ]);
});

const down: Record<string, DriveBehaviour> = {
  'a closed connection': (_request, response) => {
    response.destroy();
    return true;
  },
  'no answer': () => true,
  'an error of drive': (_request, response) => {
    const problem = { code: 'service_unavailable', status: 503, requestId: 'r-1' };
    response
      .writeHead(503, { 'content-type': 'application/problem+json' })
      .end(JSON.stringify(problem));
    return true;
  },
  'an error of a proxy': (_request, response) => {
    response.writeHead(502, { 'content-type': 'text/html' }).end('<h1>Bad gateway</h1>');
    return true;
  },
  'a page instead of data': (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Welcome</h1>');
    return true;
  },
  // For example when drive has the keys of another backend.
  'a refused token': (_request, response) => {
    const problem = { code: 'invalid_token', status: 401, requestId: 'r-1' };
    response
      .writeHead(401, { 'content-type': 'application/problem+json' })
      .end(JSON.stringify(problem));
    return true;
  },
};

test('while drive is down, mail works, and the error names drive', async () => {
  await mail.db.delete(sends);
  const file = await at.upload('Hello');
  await deliver(at.ada.address, message('a.txt', 'Hello'));
  const { url } = await attachment();
  const send = () => at.ada.send({ attachments: [file] });
  const save = () => at.ada.call('POST', `${url}/save`, { roomId: at.room });
  for (const [way, behaviour] of Object.entries(down)) {
    const cases: [DriveBehaviour, typeof send][] = [
      [behaviour, send],
      [behaviour, save],
      [onContent(behaviour), send],
      [onContent(behaviour, 'PUT'), save],
    ];
    for (const [during, action] of cases) {
      between.state.behaviour = during;
      const startedAt = performance.now();
      expect(await action(), way).toMatchObject({
        status: 503,
        body: { code: 'drive_unavailable' },
      });
      expect(performance.now() - startedAt, way).toBeLessThan(10_000);
    }
    between.state.behaviour = behaviour;
    expect((await at.ada.call('GET', `${at.ada.url}/messages?folder=INBOX`)).status).toBe(200);
  }
  await notSent();
  between.state.behaviour = () => false;
  expect((await at.ada.send({ attachments: [file] })).status).toBe(201);
});

test('a drive that sends its content too slowly is given up', async () => {
  await mail.db.delete(sends);
  const file = await at.upload(Buffer.alloc(1_000));
  const trickle = (pauseMs: number) =>
    onContent((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/octet-stream' });
      const timer = setInterval(() => response.write('x'), pauseMs);
      response.on('close', () => clearInterval(timer));
      return true;
    });
  const timed = async () => {
    const startedAt = performance.now();
    const answer = await at.ada.send({ attachments: [file, await at.upload('second')] });
    expect(answer.body.code).toBe('drive_unavailable');
    return performance.now() - startedAt;
  };
  // Longer than one answer may take.
  between.state.behaviour = trickle(5_000);
  expect(await timed()).toBeLessThan(4_500);
  // Every part comes in time, but the whole never does.
  between.state.behaviour = trickle(100);
  const wholeMs = await timed();
  expect(wholeMs).toBeGreaterThan(5_500);
  expect(wholeMs).toBeLessThan(15_000);
  // Each file alone would come in time, but not all of them.
  const content = Buffer.alloc(10, 'x');
  const files = [await at.upload(content), await at.upload(content)];
  between.state.behaviour = onContent((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    let left = content.length;
    const timer = setInterval(() => {
      response.write('x');
      left -= 1;
      if (left) return;
      clearInterval(timer);
      response.end();
    }, 400);
    return true;
  });
  expect((await at.ada.send({ attachments: files })).body.code).toBe('drive_unavailable');
  await notSent();
});

test('a drive that does not finish is given up also after a garbage collection', async () => {
  await mail.db.delete(sends);
  let closed = 0;
  /** The first byte, and then one more after each pause. */
  const stall = (pauseMs: number) =>
    onContent((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/octet-stream' }).write('x');
      const timer = setInterval(() => response.write('x'), pauseMs);
      response.on('close', () => {
        closed += 1;
        clearInterval(timer);
      });
      return true;
    });
  const file = await at.upload(Buffer.alloc(2 * MB));
  const real = globalThis.fetch;
  const ways: Record<string, typeof fetch> = {
    'as it is': real,
    // Whatever becomes of the signal, the place for a large message must be free again.
    'without a signal': (input, init) =>
      real(input instanceof Request ? new Request(input, { signal: null }) : input, init),
  };
  for (const [way, fetch] of Object.entries(ways)) {
    for (const pauseMs of [60_000, 100]) {
      const name = `${way}, ${pauseMs} ms`;
      closed = 0;
      between.state.behaviour = stall(pauseMs);
      // Not with `vi.spyOn`, which would hold every request.
      globalThis.fetch = fetch;
      cleanups.push(async () => {
        globalThis.fetch = real;
      });
      const startedAt = performance.now();
      const answer = at.ada.send({ attachments: [file] });
      await sleep(500);
      await collectGarbage();
      const waited = await Promise.race([answer, sleep(12_000, undefined, { ref: false })]);
      expect(waited?.body.code, name).toBe('drive_unavailable');
      expect(performance.now() - startedAt, name).toBeLessThan(12_000);
      await vi.waitFor(() => expect(closed, name).toBe(1));
    }
  }
  await notSent();
}, 90_000);

test('content that nobody wants any more gives its connection back', async () => {
  let closed = false;
  const file = await at.upload(Buffer.alloc(MB));
  between.state.behaviour = onContent((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' }).write('x');
    response.on('close', () => {
      closed = true;
    });
    return true;
  });
  const client = createDrive({ url: between.url });
  const token = (await at.inDrive('ada').headers()).authorization.replace('Bearer ', '');
  const [content] = client.read(token, await client.find(token, [file]));
  await once(content as Readable, 'readable');
  await collectGarbage();
  content?.destroy();
  await vi.waitFor(() => expect(closed).toBe(true));
});

test('a token that expires on the way asks for a new one', async () => {
  await mail.db.delete(sends);
  const file = await at.upload('Hello');
  between.state.behaviour = onContent((_request, response) => {
    const problem = { code: 'token_expired', status: 401, requestId: 'r-1' };
    response
      .writeHead(401, { 'content-type': 'application/problem+json' })
      .end(JSON.stringify(problem));
    return true;
  });
  expect(await at.ada.send({ attachments: [file] })).toMatchObject({
    status: 401,
    body: { code: 'token_expired' },
  });
  await notSent();
});

test('without DRIVE_URL, mail starts and says what is missing', async () => {
  const alone = await other({ env: { DRIVE_URL: '' } });
  expect((await alone.at.ada.send()).status).toBe(201);
  expect((await alone.at.ada.send({ attachments: [] })).status).toBe(201);
  const file = await alone.at.upload('Hello');
  await deliver(alone.at.ada.address, message('a.txt', 'Hello'));
  const { url } = await attachment(alone.at.ada);
  const answers = [
    await alone.at.ada.send({ attachments: [file] }),
    await alone.at.ada.call('POST', `${url}/save`, { roomId: alone.at.room }),
  ];
  for (const answer of answers) {
    expect(answer).toMatchObject({ status: 422, body: { code: 'drive_not_connected' } });
  }
  expect(between.state.requests).toEqual([]);
});

/** A message with one attachment. */
const message = (name: string, content: string | Buffer, type = 'application/octet-stream') =>
  [
    'From: Bob <bob@example.com>',
    'To: Ada <ada@example.com>',
    'Subject: With an attachment',
    `Message-ID: <${randomUUID()}@example.com>`,
    'Content-Type: multipart/mixed; boundary=a',
    '',
    '--a',
    'Content-Type: text/plain',
    '',
    'See the attachment',
    '--a',
    `Content-Type: ${type}`,
    `Content-Disposition: attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Content-Transfer-Encoding: base64',
    '',
    ...(Buffer.from(content)
      .toString('base64')
      .match(/.{1,76}/g) ?? []),
    '--a--',
    '',
  ].join('\n');

const latest = async ({ url, call }: { url: string; call: Call } = at.ada) =>
  (await call('GET', `${url}/messages?folder=INBOX`)).body.items[0];

/** The only attachment of the latest message. */
async function attachment(who: { url: string; call: Call } = at.ada) {
  const { id } = await latest(who);
  const { body } = await who.call('GET', `${who.url}/messages/${id}`);
  const [found] = body.attachments;
  return { ...found, messageId: id, url: `${who.url}/messages/${id}/attachments/${found.id}` };
}

const contentOf = async (id: string) => {
  const headers = await at.inDrive('ada').headers();
  const response = await fetch(`${drive.origin}/v1/files/${id}/content`, { headers });
  return Buffer.from(await response.arrayBuffer());
};

test('a received attachment is saved to a room and to a folder', async () => {
  const content = randomBytes(2_500_000);
  await deliver(at.ada.address, message('Zdjęcie.png', content, 'image/png'));
  const { url } = await attachment();
  const save = (body: object) => at.ada.call('POST', `${url}/save`, body);
  const saved = await save({ roomId: at.room });
  expect(saved).toEqual({
    status: 201,
    body: { type: 'drive.file', id: expect.any(String) },
  });
  const file = await at.inDrive('ben')('GET', `/v1/files/${saved.body.id}`);
  expect(file.body).toMatchObject({
    roomId: at.room,
    folderId: null,
    uploaderId: 'ada',
    name: 'Zdjęcie.png',
    contentType: 'image/png',
    size: content.length,
    sha256: sha256(content),
    metadata: {},
  });
  expect((await contentOf(saved.body.id)).equals(content)).toBe(true);

  const folder = await at.inDrive('ada')('POST', `/v1/rooms/${at.room}/folders`, { name: 'Mail' });
  const inFolder = await save({ roomId: at.room, folderId: folder.body.id });
  // Saving again makes another file, like uploading it again.
  expect(inFolder.body.id).not.toBe(saved.body.id);
  const second = await at.inDrive('ada')('GET', `/v1/files/${inFolder.body.id}`);
  expect(second.body).toMatchObject({ folderId: folder.body.id, name: 'Zdjęcie.png' });

  // The answer can be sent on as it is.
  expect((await at.ada.send({ attachments: [saved.body] })).status).toBe(201);
  const [received_] = (await received()).attachments;
  expect(Buffer.from(received_?.content as ArrayBuffer).equals(content)).toBe(true);
});

test('drive decides who can save, where, and how much', async () => {
  const other = await place(mail);
  const small = message('a.txt', 'Hello');
  await deliver(at.cleo.address, small);
  await deliver(at.ada.address, small);
  const [ofAda, ofCleo] = [await attachment(), await attachment(at.cleo)];
  const save = (who: { call: Call }, url: string, body: object) =>
    who.call('POST', `${url}/save`, body);
  const refused = async (who: { call: Call }, url: string, body: object, expected: unknown[]) => {
    const answer = await save(who, url, body);
    expect([answer.status, answer.body.code]).toEqual(expected);
  };
  await refused(at.cleo, ofCleo.url, { roomId: at.room }, [403, 'insufficient_role']);
  await refused(at.ada, ofAda.url, { roomId: other.room }, [404, 'room_not_found']);
  await refused(at.ada, ofAda.url, { roomId: randomUUID() }, [404, 'room_not_found']);
  const folderId = randomUUID();
  await refused(at.ada, ofAda.url, { roomId: at.room, folderId }, [404, 'folder_not_found']);
  await refused(at.ada, ofAda.url, {}, [400, 'validation_failed']);
  await refused(at.ada, ofAda.url, { roomId: '../x' }, [400, 'validation_failed']);
  await refused(at.ada, `${ofAda.url}9`, { roomId: at.room }, [404, 'attachment_not_found']);
  // Another person's mailbox looks like none.
  await refused(at.cleo, ofAda.url, { roomId: at.room }, [404, 'mailbox_not_found']);

  await deliver(at.ada.address, message('big.bin', Buffer.alloc(MAX_FILE_BYTES + 1)));
  const { url } = await attachment();
  const large = await save(at.ada, url, { roomId: at.room });
  expect(large).toMatchObject({
    status: 422,
    body: { code: 'file_too_large', errors: [{ field: 'size' }] },
  });
});

test('drive accepts every name and type that a stranger can think of', async () => {
  const names = [
    '../../etc/passwd',
    'a\\b.txt',
    '..',
    '.',
    '',
    ' ',
    'a\u0000b\r\nc.txt',
    'invoice\u202Efdp.exe',
    'x'.repeat(400),
    '🙂'.repeat(200),
    `${'x'.repeat(254)}🙂.pdf`,
    'CON',
  ];
  for (const name of names) {
    await deliver(at.ada.address, message(name, 'Hello', "x'y%z/a*b"));
    const { url } = await attachment();
    const saved = await at.ada.call('POST', `${url}/save`, { roomId: at.room });
    expect(saved.status, JSON.stringify(name)).toBe(201);
    const file = await at.inDrive('ada')('GET', `/v1/files/${saved.body.id}`);
    expect(file.body.name, JSON.stringify(name)).toMatch(/^[^/\\\p{Cc}\u202E]{1,255}$/u);
    expect(file.body.contentType).toBe('application/octet-stream');
  }
});

test('a failed upload leaves no file behind', async () => {
  mail.logs.length = 0;
  const content = randomBytes(2_500_000);
  await deliver(at.ada.address, message('a.bin', content));
  const { url, messageId } = await attachment();
  const room = (await mail.server('POST', `/v1/rooms/${at.id}/children`, { name: 'Empty' })).body
    .id;
  const save = () => at.ada.call('POST', `${url}/save`, { roomId: room });
  const announced = () => drive.db.$client.query('select id from files where room_id = $1', [room]);
  const ways: Record<string, DriveBehaviour> = {
    'a lost upload': (_request, response) => {
      setTimeout(() => response.destroy(), 50);
      return true;
    },
    'a lost answer': (_request, _response, forward) => {
      forward((answer) => void answer.resume());
      return true;
    },
  };
  for (const [way, behaviour] of Object.entries(ways)) {
    between.state.behaviour = onContent(behaviour, 'PUT');
    expect(await save(), way).toMatchObject({ status: 503, body: { code: 'drive_unavailable' } });
    expect((await announced()).rows, way).toEqual([]);
  }
  expect(mail.logs.join('')).not.toContain('file_not_removed');
  // Only drive can remove it now, which it does after a day.
  between.state.behaviour = ({ method }, response) => {
    if (method !== 'PUT' && method !== 'DELETE') return false;
    response.destroy();
    return true;
  };
  expect((await save()).body.code).toBe('drive_unavailable');
  const [left] = (await announced()).rows;
  const entry = mail.logs.map((line) => JSON.parse(line)).find(({ fileId }) => fileId);
  expect(entry).toMatchObject({ msg: 'file_not_removed', fileId: left.id });
  await drive.db.$client.query('delete from files where id = $1', [left.id]);

  // Without the answer, nobody knows the ID of the file, or whether there is one.
  mail.logs.length = 0;
  between.state.behaviour = ({ method }, response, forward) => {
    if (method !== 'POST') return false;
    forward((answer) => {
      answer.resume();
      response.destroy();
    });
    return true;
  };
  expect((await save()).body.code).toBe('drive_unavailable');
  expect((await announced()).rows).toHaveLength(1);
  const warnings = mail.logs.map((line) => JSON.parse(line)).filter(({ level }) => level === 40);
  expect(warnings).toMatchObject([{ msg: 'file_may_be_left', roomId: room }]);
  await drive.db.$client.query('delete from files where room_id = $1', [room]);
  // Nothing is left when drive refuses the file.
  mail.logs.length = 0;
  between.state.behaviour = () => false;
  const gone = { roomId: randomUUID() };
  expect((await at.ada.call('POST', `${url}/save`, gone)).body.code).toBe('room_not_found');
  expect(mail.logs.join('')).not.toContain('file_may_be_left');

  // The message is deleted when half of it is on its way to drive.
  let isAnnounced = false;
  between.state.behaviour = (request) => {
    isAnnounced ||= request.method === 'POST';
    return false;
  };
  changeClients(mail.connected.imap, (client) => {
    const fetchOne = client.fetchOne.bind(client);
    vi.spyOn(client, 'fetchOne').mockImplementation(async (range, query, options) => {
      const [part] = (query.bodyParts ?? []) as { start?: number }[];
      if (isAnnounced && part?.start) return false;
      return fetchOne(range, query, options);
    });
  });
  expect(await save()).toMatchObject({ status: 404, body: { code: 'message_not_found' } });
  expect((await announced()).rows).toEqual([]);
  expect(messageId).toBeTruthy();
});

test('losing the room during an upload is not an error of drive', async () => {
  mail.logs.length = 0;
  // Drive answers before it has all of it.
  await deliver(at.ada.address, message('a.bin', randomBytes(7_500_000)));
  const { url } = await attachment();
  const room = (await mail.server('POST', `/v1/rooms/${at.id}/children`, { name: 'Gone' })).body.id;
  between.state.behaviour = onContent((_request, _response, forward) => {
    void mail.server('DELETE', `/v1/rooms/${room}`).then(() => forward());
    return true;
  }, 'PUT');
  const use = vi.spyOn(mail.connected.imap, 'use');
  expect(await at.ada.call('POST', `${url}/save`, { roomId: room })).toMatchObject({
    status: 404,
    body: { code: 'room_not_found' },
  });
  // Drive has deleted the file with its room.
  expect(mail.logs.join('')).not.toContain('file_not_removed');
  // The rest is not loaded for nobody.
  const calls = use.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(use.mock.calls.length).toBe(calls);
});

/** Changes each answer of the mail server with a part of an attachment. */
const onPart = (
  service: TestMail,
  change: (start: number, load: () => Promise<Buffer>) => Promise<Buffer>,
) =>
  changeClients(service.connected.imap, (client) => {
    const fetchOne = client.fetchOne.bind(client);
    vi.spyOn(client, 'fetchOne').mockImplementation(async (range, query, options) => {
      const [part] = (query.bodyParts ?? []) as { key: string; start?: number }[];
      const found = await fetchOne(range, query, options);
      if (!found || part?.start === undefined) return found;
      const content = found.bodyParts?.get(part.key) ?? Buffer.alloc(0);
      const changed = await change(part.start, async () => content);
      return { ...found, bodyParts: new Map([[part.key, changed]]) };
    });
  });

const withRoom = async () => {
  const room = (await mail.server('POST', `/v1/rooms/${at.id}/children`, { name: 'Empty' })).body
    .id;
  return {
    room,
    rows: () => drive.db.$client.query('select id from files where room_id = $1', [room]),
  };
};

test('an attachment that the mail server gives in two versions is not saved', async () => {
  const { room, rows } = await withRoom();
  await deliver(at.ada.address, message('a.txt', 'Hello'));
  const { url } = await attachment();
  let loaded = 0;
  onPart(mail, async (_start, load) => {
    loaded += 1;
    return loaded === 1 ? load() : Buffer.from('SGVMTE8=');
  });
  expect(await at.ada.call('POST', `${url}/save`, { roomId: room })).toMatchObject({
    status: 503,
    body: { code: 'mail_server_unavailable' },
  });
  expect(loaded).toBe(2);
  expect((await rows()).rows).toEqual([]);
});

test('a mailbox that is lost while its attachment is measured is not read any more', async () => {
  const { room, rows } = await withRoom();
  const extra = await mail.assign(at.id, { userId: 'ada' });
  const who = { url: extra.url, call: at.ada.call };
  await deliver(extra.address, message('a.txt', 'Hello'));
  const { url } = await attachment(who);
  onPart(mail, async (_start, load) => {
    await mail.server('DELETE', extra.url);
    return load();
  });
  expect(await at.ada.call('POST', `${url}/save`, { roomId: room })).toMatchObject({
    status: 404,
    body: { code: 'mailbox_not_found' },
  });
  expect((await rows()).rows).toEqual([]);
});

test('an attachment that takes too long to measure is given up', async () => {
  const hasty = await other({ drive: { contentMs: 1_000 } });
  await deliver(hasty.at.ada.address, message('a.bin', randomBytes(4_000_000)));
  const { url } = await attachment(hasty.at.ada);
  onPart(hasty, async (_start, load) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    return load();
  });
  expect(await hasty.at.ada.call('POST', `${url}/save`, { roomId: hasty.at.room })).toMatchObject({
    status: 503,
    body: { code: 'mail_server_unavailable' },
  });
  expect(between.state.requests).toEqual([]);
});

test('saving large attachments waits for the same places as sending large messages', async () => {
  await deliver(at.ada.address, message('a.bin', randomBytes(2_500_000)));
  const { url } = await attachment();
  const save = () => at.ada.call('POST', `${url}/save`, { roomId: at.room });
  const take = () => mail.connected.places.large.take(at.ada.id);
  const places = [await take(), await take()];
  let isDone = false;
  const saving = save().then((answer) => {
    isDone = true;
    return answer;
  });
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(isDone).toBe(false);
  for (const { release } of places) release();
  expect((await saving).status).toBe(201);
  // A failure gives its place back.
  between.state.behaviour = onContent((_request, response) => {
    response.destroy();
    return true;
  }, 'PUT');
  for (let count = 0; count < 3; count += 1) expect((await save()).status).toBe(503);
  for (const { release } of [await take(), await take()]) release();
});

test('a slow mail server does not count as a slow drive', async () => {
  const patient = await other({ drive: { contentMs: 40_000 } });
  await deliver(patient.at.ada.address, message('a.bin', randomBytes(300_000)));
  const { url } = await attachment(patient.at.ada);
  onPart(patient, async (_start, load) => {
    // Longer than drive may take for an answer.
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    return load();
  });
  const saved = await patient.at.ada.call('POST', `${url}/save`, { roomId: patient.at.room });
  expect(saved.status).toBe(201);
});

test('neither the token nor a name of a file gets into the logs', async () => {
  mail.logs.length = 0;
  const file = await at.upload('Hello', { name: 'secret-name.txt' });
  await deliver(at.ada.address, message('secret-name.txt', 'Hello'));
  const { url } = await attachment();
  const both = async () => {
    const answers = [
      await at.ada.send({ attachments: [file] }),
      await at.ada.call('POST', `${url}/save`, { roomId: at.room }),
    ];
    return answers.map(({ body }) => JSON.stringify(body)).join('');
  };
  let bodies = await both();
  for (const behaviour of Object.values(down)) {
    between.state.behaviour = behaviour;
    bodies += await both();
  }
  const logs = mail.logs.join('');
  expect(logs).toContain('drive_unavailable');
  // Which answer of drive it was, and where to find it in the logs of drive.
  expect(logs).toContain('service_unavailable (request r-1)');
  const tokens = between.state.requests.map(({ headers }) => headers.authorization?.slice(7) ?? '');
  expect(tokens.length).toBeGreaterThan(5);
  for (const text of [logs, bodies]) {
    expect(text).not.toMatch(/secret-name|eyJ/);
    for (const token of tokens) expect(text).not.toContain(token);
  }
});
