import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type {} from '@roomtree/testing';
import { afterEach, expect, inject, test, vi } from 'vitest';
import { createImap, type Imap, type ImapSettings } from '../src/imap.js';
import { createSecrets } from '../src/secrets.js';
import { type Command, fakeServer } from './fake-server.js';

const secrets = createSecrets([randomBytes(32)]);
const mail = inject('mail');

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function fake(options?: Parameters<typeof fakeServer>[0]) {
  const server = await fakeServer(options);
  cleanups.push(server.close);
  return server;
}

function connected(settings: Partial<ImapSettings> & { port: number }): Imap {
  const imap = createImap(
    { host: '127.0.0.1', tls: 'off', maxMessageBytes: 1_000_000, limitMs: 1_000, ...settings },
    secrets,
  );
  cleanups.push(imap.close);
  return imap;
}

function account(username = `${randomUUID()}@example.test`, password = 'hunter2') {
  const id = randomUUID();
  return { id, username, password: secrets.encrypt(password, id) };
}

/** What a failure would put into the log, with everything attached to it. */
const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error('It did not fail');
    },
    (error) => ({ code: error.code, text: inspect(error, { depth: 10, showHidden: true }) }),
  );

test('connections are reused, at most two for a mailbox, and never shared', async () => {
  const server = await fake();
  const imap = connected(server);
  const [first, second] = [account('first'), account('second')];
  const usedBy = new Map<unknown, string>();
  const use = (mailbox: typeof first) =>
    imap.use(mailbox, async (client) => {
      expect(usedBy.get(client) ?? mailbox.username).toBe(mailbox.username);
      usedBy.set(client, mailbox.username);
      await client.noop();
    });
  await use(first);
  await use(first);
  expect(server.state.connections).toBe(1);

  // The first of each has to wait until all connections are in use.
  const { promise: allInUse, resolve } = Promise.withResolvers<void>();
  await Promise.all(
    Array.from({ length: 20 }, (_, index) =>
      imap.use(index % 2 ? first : second, async (client) => {
        const { username } = index % 2 ? first : second;
        expect(usedBy.get(client) ?? username).toBe(username);
        usedBy.set(client, username);
        if (usedBy.size === 4) resolve();
        await allInUse;
        await client.noop();
      }),
    ),
  );
  expect(server.state.logins.toSorted()).toEqual(['first', 'first', 'second', 'second']);
  expect(usedBy.size).toBe(4);
});

test('another password or username opens a new connection', async () => {
  const server = await fake();
  const imap = connected(server);
  const mailbox = account('first');
  const noop = (used: typeof mailbox) => imap.use(used, (client) => client.noop());
  await noop(mailbox);
  await noop({ ...mailbox, password: secrets.encrypt('changed', mailbox.id) });
  await noop({ ...mailbox, username: 'renamed' });
  expect(server.state.logins).toEqual(['first', 'first', 'renamed']);
  await vi.waitFor(() => expect(server.open()).toBe(1));
});

test('an unused connection is closed', async () => {
  const server = await fake();
  const imap = connected({ ...server, idleMs: 100 });
  await imap.use(account(), (client) => client.noop());
  expect(server.open()).toBe(1);
  await vi.waitFor(() => expect(server.open()).toBe(0), 3_000);
});

test('a lost connection is replaced', async () => {
  const server = await fake();
  const imap = connected(server);
  const mailbox = account();
  await imap.use(mailbox, (client) => client.noop());
  server.state.behaviour = ({ name, socket }) => {
    if (name === 'NOOP') socket.destroy();
    return name === 'NOOP';
  };
  const lost = await failure(imap.use(mailbox, (client) => client.noop()));
  expect(lost.code).toBe('mail_server_unavailable');
  server.state.behaviour = () => false;
  await imap.use(mailbox, (client) => client.noop());
  expect(server.open()).toBe(1);
});

test('a server that stops answering is not waited for, and holds nothing up', async () => {
  const silent = await fake({ greeting: null });
  const imap = connected({ ...silent, limitMs: 1_000 });
  const started = performance.now();
  const waiting = await Promise.all([1, 2, 3, 4].map(() => failure(imap.use(account(), noop))));
  expect(waiting.map(({ code }) => code)).toEqual(Array(4).fill('mail_server_unavailable'));
  expect(performance.now() - started).toBeLessThan(3_000);
  await vi.waitFor(() => expect(silent.open()).toBe(0));

  // The server stops in the middle of a command of one mailbox. Another one still works.
  const server = await fake();
  const stuck = account('stuck');
  const other = connected({ ...server, limitMs: 2_000 });
  await other.use(stuck, noop);
  server.state.behaviour = ({ name }) => name === 'STATUS';
  let ended = 0;
  const queued = Array.from({ length: 6 }, () =>
    failure(other.use(stuck, (client) => client.status('INBOX', { messages: true }))).finally(
      () => {
        ended += 1;
      },
    ),
  );
  const before = performance.now();
  await other.use(account('fine'), noop);
  expect(ended).toBe(0);
  for (const { code } of await Promise.all(queued)) expect(code).toBe('mail_server_unavailable');
  expect(performance.now() - before).toBeLessThan(5_000);
  expect(server.state.mostAtOnce).toBeLessThanOrEqual(3);
  await vi.waitFor(() => expect(server.open()).toBeLessThanOrEqual(1));
  server.state.behaviour = () => false;
  await other.use(stuck, noop);
});

test('a server that never stops sending is cut off', async () => {
  const server = await fake();
  const imap = connected({ ...server, limitMs: 5_000, maxMessageBytes: 1_000 });
  let sent = 0;
  server.state.behaviour = ({ name, socket }) => {
    if (name !== 'STATUS') return false;
    const more = () => {
      do sent += 65_536;
      while (!socket.destroyed && socket.write(Buffer.alloc(65_536, 'a')));
      if (!socket.destroyed) socket.once('drain', more);
    };
    socket.write('* OK ');
    more();
    return true;
  };
  const flooded = await failure(
    imap.use(account(), (client) => client.status('INBOX', { messages: true })),
  );
  expect(flooded).toMatchObject({ code: 'mail_server_unavailable' });
  expect(flooded.text).toMatch(/LineTooLarge|ResponseTooLarge/);
  // Long before the memory is full.
  expect(sent).toBeLessThan(40 * 1024 * 1024);
  await vi.waitFor(() => expect(server.open()).toBe(0));
});

test('a server that says goodbye during the login does not leave a dead connection', async () => {
  let isEnding = true;
  const server = await fake({
    behaviour: ({ name, tag, send }) => {
      if (!isEnding || name !== 'LIST') return false;
      send('* BYE Restarting');
      send(`${tag} OK Done`);
      return true;
    },
  });
  const imap = connected(server);
  const mailbox = account();
  const open = () => imap.use(mailbox, (client) => client.mailboxOpen('INBOX'));
  expect((await failure(open())).code).toBe('mail_server_unavailable');
  isEnding = false;
  expect((await open()).path).toBe('INBOX');
});

test('a refused password is reported without it, and not tried again at once', async () => {
  const server = await fake({
    behaviour: ({ tag, name, send }) => {
      if (name !== 'AUTHENTICATE') return false;
      send(`${tag} NO [AUTHENTICATIONFAILED] Wrong password hunter2 of ada@example.test`);
      return true;
    },
  });
  const imap = connected(server);
  const mailbox = account('ada@example.test');
  const refused = await failure(imap.use(mailbox, noop));
  expect(refused.code).toBe('mailbox_unavailable');
  // The log has to name the mailbox.
  expect(refused.text).toContain(mailbox.id);
  expect(refused.text).not.toMatch(/hunter2|ada@example|aHVudGVyMg/);

  await failure(imap.use(mailbox, noop));
  expect(server.state.connections).toBe(1);
  // A new password is tried immediately.
  await failure(imap.use({ ...mailbox, password: secrets.encrypt('new', mailbox.id) }, noop));
  expect(server.state.connections).toBe(2);

  const checked = await failure(imap.signIn('ada@example.test', 'hunter2'));
  expect(checked.code).toBe('mailbox_login_failed');
  expect(checked.text).not.toMatch(/hunter2|ada@example/);
  await vi.waitFor(() => expect(server.open()).toBe(0));
});

test('a right password that was refused works again soon, and a wrong one is tried less often', async () => {
  // Dovecot refuses every password for some seconds while it reads its accounts again.
  let isRefusing = true;
  const server = await fake({
    behaviour: ({ tag, name, send }) => {
      if (!isRefusing || name !== 'AUTHENTICATE') return false;
      send(`${tag} NO [AUTHENTICATIONFAILED] No`);
      return true;
    },
  });
  const refusedMs = 60;
  const imap = connected({ ...server, idleMs: 7, refusedMs });
  const timers = vi.spyOn(globalThis, 'setTimeout');
  cleanups.push(async () => timers.mockRestore());
  const pauses = () =>
    timers.mock.calls.map(([, ms]) => ms ?? 0).filter((ms) => ms && ms % refusedMs === 0);
  const mailbox = account();
  const code = () =>
    imap.use(mailbox, noop).then(
      () => 'works',
      (error) => error.code,
    );
  const nextAttempt = async () => {
    const before = server.state.connections;
    await vi.waitUntil(async () => (await code()) && server.state.connections > before, {
      timeout: 10_000,
      interval: 5,
    });
  };
  for (let attempt = 0; attempt < 4; attempt += 1) await nextAttempt();
  expect(pauses()).toEqual([60, 120, 240, 480]);
  isRefusing = false;
  await vi.waitFor(async () => expect(await code()).toBe('works'), 10_000);
  // It worked, so the next refusal is the first one again.
  await vi.waitFor(() => expect(server.open()).toBe(0), 5_000);
  isRefusing = true;
  await nextAttempt();
  expect(pauses()).toEqual([60, 120, 240, 480, 60]);
});

test('a login that fails for a moment is not a wrong password', async () => {
  let answer = (_: Command) => {};
  const server = await fake({
    behaviour: (command) => {
      if (command.name !== 'AUTHENTICATE') return false;
      answer(command);
      return true;
    },
  });
  const imap = connected({ ...server, limitMs: 2_000 });
  const mailbox = account();
  const answers: Record<string, typeof answer> = {
    closed: ({ socket }) => socket.destroy(),
    goodbye: ({ send, socket }) => {
      send('* BYE Restarting');
      socket.end();
    },
  };
  for (const code of ['UNAVAILABLE', 'SERVERBUG', 'INUSE', 'LIMIT', 'CONTACTADMIN', 'NEWCODE']) {
    answers[code] = ({ tag, send }) => send(`${tag} NO [${code}] Try again later`);
  }
  for (const [name, next] of Object.entries(answers)) {
    answer = next;
    const failed = await failure(imap.use(mailbox, noop));
    expect(failed.code, name).toBe('mail_server_unavailable');
    const checked = await failure(imap.signIn('ada', 'hunter2'));
    expect(checked.code, name).toBe('mail_server_unavailable');
  }
  server.state.behaviour = () => false;
  await imap.use(mailbox, noop);
  // These will not get better by waiting.
  for (const text of ['[AUTHENTICATIONFAILED] x', '[EXPIRED] x', '[AUTHORIZATIONFAILED] x', 'x']) {
    server.state.behaviour = ({ tag, name, send }) => {
      if (name === 'AUTHENTICATE') send(`${tag} NO ${text}`);
      return name === 'AUTHENTICATE';
    };
    const checked = await failure(imap.signIn('ada', 'hunter2'));
    expect(checked.code, text).toBe('mailbox_login_failed');
  }
});

test('a password that no key can decrypt never reaches the server', async () => {
  const server = await fake();
  const other = createSecrets([randomBytes(32)]);
  const mailbox = account();
  const unreadable = { ...mailbox, password: other.encrypt('hunter2', mailbox.id) };
  const refused = await failure(connected(server).use(unreadable, noop));
  expect(refused.code).toBe('mailbox_unavailable');
  expect(refused.text).toContain(mailbox.id);
  // As if someone had copied the row of another mailbox.
  const moved = await failure(connected(server).use({ ...mailbox, id: randomUUID() }, noop));
  expect(moved.code).toBe('mailbox_unavailable');
  expect(server.state.logins).toEqual([]);
});

test('with TLS required, nothing is sent to a server without it', async () => {
  for (const behaviour of [
    () => false,
    // Claims to support it, and then refuses or answers in clear text.
    ({ tag, name, send }: Parameters<NonNullable<Behaviour>>[0]) => {
      if (name === 'CAPABILITY') send('* CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN');
      send(name === 'STARTTLS' ? `${tag} NO Not today` : `${tag} OK Done`);
      return true;
    },
    ({ tag, name, send }: Parameters<NonNullable<Behaviour>>[0]) => {
      if (name === 'CAPABILITY') send('* CAPABILITY IMAP4rev1 STARTTLS AUTH=PLAIN');
      send(`${tag} OK Done`);
      return true;
    },
  ]) {
    const server = await fake({ behaviour });
    for (const tls of ['starttls', 'implicit'] as const) {
      const imap = connected({ ...server, tls });
      const refused = await failure(imap.use(account('ada'), noop));
      expect(refused.code).toBe('mail_server_unavailable');
      expect((await failure(imap.signIn('ada', 'hunter2'))).code).toBe('mail_server_unavailable');
    }
    expect(server.lines.join('\n')).not.toMatch(/AUTHENTICATE|LOGIN/i);
  }
});

test('a real server is reached with TLS in both ways, if its certificate is valid', async () => {
  const username = `${randomUUID()}@example.test`;
  for (const [tls, port] of [
    ['implicit', mail.tlsPort],
    ['starttls', mail.port],
  ] as const) {
    const trusted = connected({ host: mail.host, port, tls, ca: mail.ca, limitMs: 10_000 });
    await trusted.signIn(username, mail.password);
    await trusted.use(account(username, mail.password), async (client) => {
      expect(client.secureConnection).toBe(true);
      expect((await client.list()).map(({ path }) => path)).toContain('INBOX');
    });
    expect((await failure(trusted.signIn(username, 'wrong'))).code).toBe('mailbox_login_failed');

    const unknown = connected({ host: mail.host, port, tls });
    const refused = await failure(unknown.signIn(username, mail.password));
    expect(refused.code).toBe('mail_server_unavailable');
    expect(refused.text).toMatch(/CERT|SIGNATURE/);
  }
});

type Behaviour = NonNullable<Parameters<typeof fakeServer>[0]>['behaviour'];
const noop = (client: { noop(): Promise<unknown> }) => client.noop();
