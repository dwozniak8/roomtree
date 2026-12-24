import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setImmediate, setTimeout as sleep } from 'node:timers/promises';
import { afterAll, expect, test } from 'vitest';
import { createPlaces } from '../src/places.js';
import { createReader, HEADER_BYTES, placeOf } from '../src/reader.js';

const reader = createReader();
afterAll(() => reader.close());

const read = (type: string, body: string | Buffer, ...headers: string[]) =>
  reader.content(
    Buffer.concat([
      Buffer.from([`Content-Type: ${type}`, ...headers, '', ''].join('\r\n')),
      Buffer.from(body),
    ]),
    false,
  );
const header = async (...lines: string[]) =>
  (await reader.headers([Buffer.from([...lines, '', ''].join('\r\n'))]))[0];

test('text in old and wrong character sets is readable', async () => {
  const text = (charset: string, hex: string) =>
    read(`text/plain; charset=${charset}`, Buffer.from(hex, 'hex')).then((content) =>
      content.text?.trim(),
    );
  expect(await text('iso-8859-2', '7a61bff3b3e6')).toBe('zażółć');
  expect(await text('windows-1250', '7a61bff3b3e6')).toBe('zażółć');
  expect(await text('koi8-r', 'f0d2c9d7c5d4')).toBe('Привет');
  expect(await text('shift_jis', '93fa967b')).toBe('日本');
  expect(await text('gb2312', 'c4e3bac3')).toBe('你好');
  expect(await text('no-such-charset', '6869')).toBe('hi');
  // Not valid in the character set it claims.
  expect(await text('utf-8', '68ff69')).toMatch(/^h.i$/);
});

test('names in a header are decoded, and nonsense in it does no harm', async () => {
  expect(
    await header(
      'Subject: =?utf-8?q?Za=C5=BC=C3=B3=C5=82=C4=87?= x',
      'From: =?iso-8859-2?q?=A3ukasz?= <lukasz@example.com>',
      'To: Team: ada@example.com, "B, C" <b@example.com>;, d@example.com',
      'Date: Thu, 01 Jan 2026 10:00:00 +0200',
      'Message-ID: <a@example.com>',
      'In-Reply-To: <b@example.com>',
    ),
  ).toEqual({
    subject: 'Zażółć x',
    from: [{ name: 'Łukasz', address: 'lukasz@example.com' }],
    replyTo: [],
    to: [
      { name: '', address: 'ada@example.com' },
      { name: 'B, C', address: 'b@example.com' },
      { name: '', address: 'd@example.com' },
    ],
    cc: [],
    bcc: [],
    date: '2026-01-01T08:00:00.000Z',
    messageId: '<a@example.com>',
    // Without `References`, the message that it answers (RFC 5322).
    references: ['<b@example.com>'],
    incomplete: [],
  });
  const empty = await header('');
  expect(empty).toMatchObject({ subject: '', from: [], date: null, messageId: null });
  for (const date of ['yesterday', 'Fri, 31 Dec 99999 00:00:00 +0000', '']) {
    expect(await header(`Date: ${date}`), date).toMatchObject({ date: null });
  }
  // The name must not look like the address.
  expect(await header('From: =?utf-8?q?ceo=40example.com?= <x@evil.test>')).toMatchObject({
    from: [{ address: 'x@evil.test' }],
  });
});

const people = (count: number) =>
  Array.from({ length: count }, (_, index) => `P${index} <p${index}@example.com>`).join(',\r\n ');

test('an address field has at most 100 people, and says when there are more', async () => {
  const names = { from: 'From', replyTo: 'Reply-To', to: 'To', cc: 'Cc', bcc: 'Bcc' } as const;
  for (const [field, name] of Object.entries(names) as [keyof typeof names, string][]) {
    if (field === 'from') continue;
    const exact = await header(`${name}: ${people(100)}`);
    expect([exact?.[field].length, exact?.incomplete], name).toEqual([100, []]);
    const more = await header(`${name}: ${people(101)}`);
    expect([more?.[field].length, more?.incomplete], name).toEqual([100, [field]]);
    expect(more?.[field].at(-1), name).toEqual({ name: 'P99', address: 'p99@example.com' });
  }
  // The parser keeps one sender, but that can be a group.
  for (const name of ['From', 'To']) {
    const group = await header(`${name}: Team: ${people(101)};`);
    expect(group?.[name === 'To' ? 'to' : 'from'], name).toHaveLength(100);
    expect(group?.incomplete, name).toEqual([name.toLowerCase()]);
  }
});

test('no other value of a header can be of any length', async () => {
  const long = 'x'.repeat(15_000);
  const read = await header(`Subject: ${long}`, `From: ${long} <a@example.com>`, `To: ${long}@b.c`);
  expect(read?.subject).toBe('x'.repeat(1_000));
  expect(read?.from).toEqual([{ name: 'x'.repeat(255), address: 'a@example.com' }]);
  // A part of an address would be the address of someone else.
  expect(read?.to).toEqual([{ name: '', address: '' }]);
  expect(read?.incomplete).toEqual(['subject', 'from', 'to']);
  expect((await header(`Message-ID: <${long}@b.c>`))?.messageId).toBeNull();
  // Each would take six characters in the answer.
  expect(
    await header('Subject: a\x01=?utf-8?q?=00=01?=b', 'To: =?utf-8?q?x=01y?= <a\x01@b.c>'),
  ).toMatchObject({ subject: 'a b', to: [{ name: 'x y', address: '' }] });
});

test('a hundred people with long names do not make an answer long', async () => {
  const name = 'n'.repeat(240);
  const long = Array.from({ length: 100 }, (_, index) => `${name} <p${index}@example.com>`);
  const read = await header(`To: ${long.join(',\r\n ')}`);
  const length = read?.to.reduce((sum, person) => sum + person.name.length, 0) ?? 0;
  expect(length).toBeGreaterThan(9_000);
  expect(length).toBeLessThan(10_000);
  expect(read?.incomplete).toEqual(['to']);
});

test('fields beyond the part of a header that is loaded are not shown as missing', async () => {
  const start = `Subject: Hello\r\nTo: ${people(3)},\r\n `;
  const cut = Buffer.alloc(HEADER_BYTES, start + people(5_000));
  const [read] = await reader.headers([cut]);
  expect(read?.subject).toBe('Hello');
  expect(read?.incomplete).toEqual(['from', 'replyTo', 'to', 'cc', 'bcc']);
});

test('several authors are never shown as one', async () => {
  for (const lines of [
    ['From: a@b.c, d@e.f'],
    ['From: a@b.c', 'From: d@e.f'],
    ['From: Team: a@b.c;, d@e.f'],
  ]) {
    expect((await header(...lines))?.incomplete, lines.join()).toEqual(['from']);
  }
  expect((await header('From: "B, A" <a@b.c>'))?.incomplete).toEqual([]);
});

const parse = async () => 'done';

test('few pages are in memory at once, and too many requests are refused', async () => {
  const crowded = createReader({ queue: 20 });
  let running = 0;
  let most = 0;
  const load = async () => {
    running += 1;
    most = Math.max(most, running);
    await sleep(20);
  };
  const parse = async () => {
    await sleep(20);
    running -= 1;
  };
  const results = await Promise.allSettled(
    Array.from({ length: 50 }, (_, index) =>
      crowded.whenRoomForHeaders(String(index), load, parse),
    ),
  );
  expect(most).toBe(16);
  const refused = results.filter(({ status }) => status === 'rejected');
  expect(refused).toHaveLength(50 - 16 - 20);
  expect(refused[0]).toMatchObject({ reason: { code: 'service_unavailable' } });
  await crowded.close();
});

test('a page that is slow to arrive makes room, but one that is parsed does not', async () => {
  const patient = createReader({ slowMs: 100 });
  const { promise: hang, resolve: release } = Promise.withResolvers<void>();
  const slow = Array.from({ length: 16 }, (_, index) =>
    patient.whenRoomForHeaders(`slow ${index}`, () => hang, parse),
  );
  expect(await patient.whenRoomForHeaders('other', async () => {}, parse)).toBe('done');
  release();
  expect(await Promise.all(slow)).toEqual(Array(16).fill('done'));

  const { promise: work, resolve: finish } = Promise.withResolvers<string>();
  const busy = Array.from({ length: 16 }, (_, index) =>
    patient.whenRoomForHeaders(
      `busy ${index}`,
      async () => {},
      () => work,
    ),
  );
  let isDone = false;
  const next = patient
    .whenRoomForHeaders('other', async () => {}, parse)
    .then(() => {
      isDone = true;
    });
  await sleep(300);
  expect(isDone).toBe(false);
  finish('done');
  await Promise.all([...busy, next]);
  await patient.close();
});

test('one mailbox cannot take every place, and nobody waits forever', async () => {
  const strict = createReader({ waitMs: 200, slowMs: 60_000 });
  const { promise: hang, resolve: release } = Promise.withResolvers<void>();
  const greedy = Array.from({ length: 20 }, () =>
    strict.whenRoomForHeaders('greedy', () => hang, parse).catch(({ code }) => code),
  );
  expect(await strict.whenRoomForHeaders('other', async () => {}, parse)).toBe('done');
  await sleep(300);
  release();
  const outcomes = await Promise.all(greedy);
  expect(outcomes.filter((outcome) => outcome === 'done')).toHaveLength(2);
  expect(outcomes.filter((outcome) => outcome === 'service_unavailable')).toHaveLength(18);
  // Those that gave up do no work later.
  expect(await strict.whenRoomForHeaders('greedy', async () => {}, parse)).toBe('done');
  await strict.close();
});

test.each([
  ['large messages', { atOnce: 4, queue: 20 }],
  ['small messages', { atOnce: 20, queue: 200 }],
  ['pages', { atOnce: 16, queue: 100 }],
])('one mailbox has at most a quarter of the line for %s', async (_name, size) => {
  const places = createPlaces({ ...size, perMailbox: 2, waitMs: 60_000 });
  const outcomes: string[] = [];
  const take = (id: string) =>
    places.take(id).then(
      (place) => {
        outcomes.push(id);
        return place;
      },
      ({ code }) => {
        outcomes.push(`${id} ${code}`);
        return undefined;
      },
    );
  const greedy = Array.from({ length: size.atOnce + size.queue }, () => take('greedy'));
  await sleep(20);
  const count = (outcome: string) => outcomes.filter((one) => one === outcome).length;
  expect(count('greedy')).toBe(2);
  const allowed = 2 + size.queue / 4;
  expect(count('greedy service_unavailable')).toBe(greedy.length - allowed);
  const other = await take('other');
  expect(count('other')).toBe(1);
  other?.release();
  // Everyone in the line gets a turn, and then the mailbox can use it again.
  for (const place of greedy) (await place)?.release();
  expect(count('greedy')).toBe(allowed);
  await sleep(20);
  (await take('greedy'))?.release();
  expect(count('greedy')).toBe(allowed + 1);
});

const MB = 1024 * 1024;
const fill = (text: string, bytes: number) => text.repeat(Math.ceil(bytes / text.length));

test('a crafted message is refused or read in bounded time, and blocks nobody', async () => {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  const html = (body: string) => read('text/html; charset=utf-8', body);
  const attacks: Record<string, () => Promise<unknown>> = {
    'open elements': () => html(fill('<div>', 25 * MB)),
    'closed elements': () => html(fill('<b>x</b>', 25 * MB)),
    'unclosed attributes': () => html(fill('<a href="', 5 * MB)),
    'many attributes': () => html(`<p ${fill('a=1 ', 5 * MB)}>`),
    'long style': () => html(`<p style="${fill('color:red;', 5 * MB)}">x</p>`),
    'nested style': () => html(`<p style="${fill('a{', 1 * MB)}">x</p>`),
    'slow style': () => html(fill(`<p style="color:${'1'.repeat(199)}!">x</p>`, 5 * MB)),
    'many images': () => html(fill('<img src=//a>', 10 * MB)),
    comments: () => html(fill('<!--', 10 * MB)),
    entities: () => html(fill('&amp', 10 * MB)),
    'less than': () => html(fill('<', 5 * MB)),
    'closing tags': () => html(fill('</p>', 10 * MB)),
    iframes: () => html(fill('<iframe>', 1 * MB)),
    'quoted-printable': () =>
      read('text/plain', fill('=\r\n', 10 * MB), 'Content-Transfer-Encoding: quoted-printable'),
    flowed: () => read('text/plain; format=flowed; delsp=yes', fill('> x \r\n', 10 * MB)),
    'deep nesting': () => {
      const start = Array.from(
        { length: 5_000 },
        (_, index) => `Content-Type: multipart/mixed; boundary="${index}"\r\n\r\n--${index}\r\n`,
      );
      return reader.content(Buffer.from(start.join('')), false);
    },
    'many parts': () => read('multipart/mixed; boundary=a', fill('--a\r\n\r\nx\r\n', 5 * MB)),
    'long boundary': () =>
      read(`multipart/mixed; boundary=${'a'.repeat(100_000)}`, fill('--aaaa\r\n', 5 * MB)),
  };
  const slow: string[] = [];
  for (const [name, attack] of Object.entries(attacks)) {
    const started = performance.now();
    const outcome = await attack().then(
      () => 'read',
      (error) => error.code ?? String(error),
    );
    const ms = Math.round(performance.now() - started);
    expect(['read', 'message_too_large'], name).toContain(outcome);
    expect(ms, name).toBeLessThan(12_000);
    if (ms > 1_000) slow.push(`${name}: ${outcome} after ${ms} ms`);
  }
  if (process.env.MEASURE) console.log(slow.join('\n'));
  delay.disable();
  expect(delay.max / 1e6).toBeLessThan(1_000);
  expect((await read('text/plain', 'still here')).text).toBe('still here\n');
}, 200_000);

test('a message of more than a thousand parts is refused', async () => {
  const parts = (count: number) =>
    read('multipart/mixed; boundary=a', `${'--a\r\n\r\nx\r\n'.repeat(count)}--a--\r\n`);
  expect((await parts(500)).text).toContain('x');
  // It takes long enough that its answer never comes before the pause.
  const page = Buffer.from(`Content-Type: text/html\r\n\r\n${fill('<p>x</p>', MB / 2)}`);
  await expect(parts(2_000)).rejects.toMatchObject({ code: 'message_too_large' });
});

test('a crafted header is read quickly', async () => {
  const crafted = [
    fill('a@b.c,', 60_000),
    fill('(', 60_000),
    fill('<', 60_000),
    fill('"\\', 60_000),
    fill('x:;', 60_000),
    fill('=?utf-8?q?', 60_000),
    fill('=?utf-8?b?4pyT?= ', 60_000),
    fill('a@', 60_000),
    fill(', ', 60_000),
    fill('\t\r\n ', 60_000),
  ].flatMap((value) =>
    ['To', 'Subject', 'Date', 'Message-ID'].map((name) => Buffer.from(`${name}: ${value}\r\n\r\n`)),
  );
  const started = performance.now();
  const headers = await reader.headers([...crafted, ...crafted, ...crafted]);
  expect(headers).toHaveLength(crafted.length * 3);
  expect(performance.now() - started).toBeLessThan(5_000);
}, 60_000);

/** Lets the service see what a thread did only after the time limit, as a busy computer can. */
async function pauseUntilLate(limitMs: number): Promise<void> {
  await setImmediate();
  const end = performance.now() + limitMs + 100;
  while (performance.now() < end);
}

test('a message that is ready right at the time limit does no harm to the next one', async () => {
  const limitMs = 2_000;
  const reader = createReader({ limitMs });
  const message = Buffer.from('Content-Type: text/plain\r\n\r\nhi');
  const content = () => reader.content(message, false);
  for (let round = 0; round < 3; round++) {
    // Now a thread is ready.
    expect((await content()).text).toBe('hi\n');
    const late = reader.content(page, false);
    await pauseUntilLate(limitMs);
    await expect(late).rejects.toMatchObject({ code: 'message_too_large' });
    expect((await content()).text).toBe('hi\n');
  }
  await reader.close();
}, 30_000);

test('running out of memory right at the time limit does not stop the service', async () => {
  const limitMs = 3_000;
  const reader = createReader({ limitMs, heapMb: 24 });
  const content = (text: string) =>
    reader.content(Buffer.from(`Content-Type: text/html\r\n\r\n${text}`), false);
  const page = fill('<p>x</p>', 25 * MB);
  expect((await content('hi')).html).toBe('hi\n');
  const late = content(page);
  await pauseUntilLate(limitMs);
  await expect(late).rejects.toMatchObject({ code: 'message_too_large' });
  // An error of the thread that nobody handles would be reported now, and fail the run.
  await sleep(500);
  expect((await content('hi')).html).toBe('hi\n');
  await reader.close();
}, 30_000);

test('running out of memory or time ends only that message', async () => {
  const small = createReader({ heapMb: 24, limitMs: 60_000 });
  const page = fill('<p>x</p>', 25 * MB);
  const message = Buffer.from(`Content-Type: text/html\r\n\r\n${page}`);
  await expect(small.content(message, false)).rejects.toMatchObject({ code: 'message_too_large' });
  expect((await small.content(Buffer.from('\r\nstill here'), false)).text).toContain('still here');
  await small.close();

  // The usual limit is enough for this one.
  const long = Buffer.from(`Content-Type: text/html\r\n\r\n${fill('<p>x</p>', 2 * MB)}`);
  expect((await reader.content(long, false)).html).toContain('<p>x</p>');
  const hurried = createReader({ limitMs: 30 });
  await expect(hurried.content(long, false)).rejects.toMatchObject({
    code: 'message_too_large',
  });
  await hurried.close();
}, 60_000);

test('requests beyond the waiting line are refused', async () => {
  const busy = createReader({ queue: 2 });
  const message = () => Buffer.from(`Content-Type: text/html\r\n\r\n${fill('<p>x</p>', MB)}`);
  const results = await Promise.allSettled(
    Array.from({ length: 10 }, () => busy.content(message(), false)),
  );
  const codes = results.map((result) =>
    result.status === 'rejected' ? result.reason.code : 'read',
  );
  expect(new Set(codes)).toEqual(new Set(['read', 'service_unavailable']));
  await busy.close();
}, 60_000);

test('an error is described by its place, without a text that may be private', () => {
  const secret = 'ada@example.com\n    at secret (/secret.js:1:2)';
  const place = placeOf(new TypeError(secret));
  expect(place).toMatch(/^TypeError at reader\.test\.ts:\d+:\d+/);
  expect(place).not.toMatch(/ada|secret/);
  // A stack is written when it is read first, so this one keeps the old text.
  const changed = new Error(secret);
  expect(changed.stack).toContain('ada');
  changed.message = 'x';
  expect(placeOf(changed)).toBe('Error');
  expect(placeOf(secret)).toBe('not an error');
});
