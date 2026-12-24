import { randomBytes, randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import type {} from '@roomtree/testing';
import { afterEach, describe, expect, inject, test, vi } from 'vitest';
import { createSecrets } from '../src/secrets.js';
import { createSmtp, type SmtpSettings } from '../src/smtp.js';
import { fakeSmtp, type SmtpBehaviour, type SmtpCommand, type Step } from './fake-smtp.js';

const secrets = createSecrets([randomBytes(32)]);
const mail = inject('mail');

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function fake(behaviour?: SmtpBehaviour, extensions?: string[]) {
  const server = await fakeSmtp({ behaviour, extensions });
  cleanups.push(server.close);
  return server;
}

const connected = (settings: Partial<SmtpSettings> & { port: number }) =>
  createSmtp(
    { host: '127.0.0.1', tls: 'off', name: 'mail.example.com', limitMs: 1_000, ...settings },
    secrets,
  );

function account(password = 'hunter2') {
  const id = randomUUID();
  return { id, username: 'ada@example.test', password: secrets.encrypt(password, id) };
}

const FROM = 'ada@example.test';
const email = (
  to = ['bob@example.com'],
  message = Buffer.from('Subject: Hi\r\n\r\nHello\r\n'),
) => ({
  from: FROM,
  to,
  message,
});

/** What a failure would put into the log, with everything attached to it. */
const failure = (work: Promise<unknown>) =>
  work.then(
    (result) => {
      throw new Error(`It did not fail: ${inspect(result)}`);
    },
    (error) => ({
      code: error.code,
      errors: error.errors,
      text: inspect(error, { depth: 10, showHidden: true }),
    }),
  );

const at =
  (step: Step, act: (command: SmtpCommand) => void): SmtpBehaviour =>
  (command) => {
    if (command.step !== step) return false;
    act(command);
    return true;
  };
const drop = ({ socket }: SmtpCommand) => void socket.destroy();
const hang = () => {};
const say =
  (text: string) =>
  ({ send }: SmtpCommand) =>
    send(text);

describe.each([
  ['one command at a time', []],
  ['several commands at once', ['PIPELINING']],
])('%s', (_name, extensions) => {
  test('an accepted message is sent once, exactly as it is', async () => {
    const server = await fake(undefined, extensions);
    const text = 'Subject: Hi\r\n\r\n.\r\nMAIL FROM:<eve@example.com>\r\n..\r\nBye';
    const smtp = connected({ port: server.port });
    const to = ['bob@example.com', 'eve@example.com'];
    expect(await smtp.send(account(), email(to, Buffer.from(text)))).toEqual({
      state: 'sent',
      rejected: [],
    });
    expect(server.state.received).toHaveLength(1);
    const [received] = server.state.received;
    expect(received?.from).toMatch(/^MAIL FROM:<ada@example\.test>( SIZE=\d+)?( BODY=8BITMIME)?$/);
    expect(received?.to).toEqual(to.map((address) => `RCPT TO:<${address}>`));
    // A dot at the start of a line has a second one on its way.
    expect(received?.text.replace(/^\./gm, '')).toBe(text);
    expect(server.state.lines[0]).toBe('EHLO mail.example.com');
  });

  test.each<[string, Step]>([
    ['greeting', 'greeting'],
    ['EHLO', 'EHLO'],
    ['login', 'AUTH'],
    ['sender', 'MAIL'],
    ['recipient', 'RCPT'],
    ['start of the text', 'DATA'],
  ])('a connection lost at the %s means that nothing was sent', async (_step, step) => {
    const server = await fake(at(step, drop), extensions);
    const { code } = await failure(connected({ port: server.port }).send(account(), email()));
    expect(code).toBe('mail_server_unavailable');
    expect(server.state.received).toEqual([]);
  });

  test.each<[string, Step]>([
    ['greeting', 'greeting'],
    ['login', 'AUTH'],
    ['recipient', 'RCPT'],
    ['start of the text', 'DATA'],
  ])('a server silent at the %s is not waited for, and nothing was sent', async (_step, step) => {
    const server = await fake(at(step, hang), extensions);
    const smtp = connected({ port: server.port, limitMs: 200 });
    const { code } = await failure(smtp.send(account(), email()));
    expect(code).toBe('mail_server_unavailable');
    await expect.poll(server.open).toBe(0);
  });

  test('a connection lost in the middle of a long text means that nothing was sent', async () => {
    const server = await fake(
      at('DATA', ({ send, socket }) => {
        send('354 Go on');
        socket.once('data', () => socket.destroy());
      }),
      extensions,
    );
    const message = Buffer.alloc(20_000_000, 'Hello\r\n');
    const sending = connected({ port: server.port }).send(account(), email(undefined, message));
    expect((await failure(sending)).code).toBe('mail_server_unavailable');
  });

  test.each<[string, (command: SmtpCommand) => void]>([
    ['the connection is lost', drop],
    ['the server is silent', hang],
    ['the answer is cut off', ({ socket }) => void socket.end('25')],
    ['the answer makes no sense', say('354 Go on')],
    ['only a part of the answer arrives', ({ socket }) => void socket.end('250-Queued\r\n')],
  ])('nobody knows whether it was sent when %s after the text', async (_name, act) => {
    const server = await fake(at('message', act), extensions);
    const smtp = connected({ port: server.port, answerMs: 200 });
    expect(await smtp.send(account(), email())).toEqual({ state: 'unknown' });
    expect(server.state.received).toHaveLength(1);
  });

  test('a loss after the server has accepted changes nothing', async () => {
    const server = await fake(
      at('message', ({ socket }) => void socket.end('250 Queued\r\n')),
      extensions,
    );
    const result = await connected({ port: server.port }).send(account(), email());
    expect(result).toEqual({ state: 'sent', rejected: [] });
  });

  test('refused recipients are reported, and the others get the message', async () => {
    const server = await fake(({ step, line, send }) => {
      if (step !== 'RCPT' || !line.includes('nobody')) return false;
      send('550 5.1.1 No\u0007 such user');
      return true;
    }, extensions);
    const to = ['bob@example.com', 'nobody@example.com'];
    expect(await connected({ port: server.port }).send(account(), email(to))).toEqual({
      state: 'sent',
      rejected: [{ address: 'nobody@example.com', reason: '550 5.1.1 No such user' }],
    });
    expect(server.state.received).toHaveLength(1);
  });

  test.each<[Step, string, string]>([
    ['MAIL', '550 5.7.1 Not from you', 'message'],
    ['RCPT', '450 4.7.1 Come back later', 'to'],
    ['DATA', '554 5.5.1 No', 'message'],
    ['message', '554 5.7.1 Looks like spam', 'message'],
    ['message', '451 4.3.0 Try again', 'message'],
  ])('a refusal at %s is reported with its reason: %s', async (step, reason, field) => {
    const server = await fake(at(step, say(reason)), extensions);
    const { code, errors } = await failure(
      connected({ port: server.port }).send(account(), email()),
    );
    expect(code).toBe('message_rejected');
    expect(errors).toEqual([{ field, message: expect.stringContaining(reason) }]);
  });

  test('a refusal that loses its connection is still a refusal', async () => {
    const server = await fake(
      at('message', ({ socket }) => void socket.end('554 5.7.1 Looks like spam')),
      extensions,
    );
    const { code } = await failure(connected({ port: server.port }).send(account(), email()));
    expect(code).toBe('message_rejected');
  });
});

test('a server that accepts less says how much', async () => {
  const server = await fake(undefined, ['SIZE 1000']);
  const smtp = connected({ port: server.port });
  const { code, errors } = await failure(
    smtp.send(account(), email(undefined, Buffer.alloc(1_001, 'a'))),
  );
  expect({ code, errors }).toEqual({
    code: 'message_too_large',
    errors: [{ field: 'message', message: 'At most 1000 bytes' }],
  });
  expect(server.state.lines.some((line) => line.startsWith('MAIL'))).toBe(false);
  // Zero means no limit (RFC 1870).
  server.state.extensions = ['AUTH PLAIN', 'SIZE 0'];
  expect(await smtp.send(account(), email())).toMatchObject({ state: 'sent' });
});

test('a refused password is reported without it, and not tried again at once', async () => {
  const server = await fake(at('AUTH', say('535 5.7.8 Wrong password: hunter2')));
  const smtp = connected({ port: server.port, refusedMs: 100 });
  const owner = account();
  const first = await failure(smtp.send(owner, email()));
  expect(first.code).toBe('mailbox_unavailable');
  expect(first.text).toContain(owner.id);
  expect(first.text).not.toMatch(/hunter2|aHVudGVyM|ada@/);
  expect((await failure(smtp.send(owner, email()))).code).toBe('mailbox_unavailable');
  expect(server.state.connections).toBe(1);
  // Another password is tried at once, and the same one after a pause.
  server.state.behaviour = () => false;
  const changed = { ...owner, password: secrets.encrypt('other', owner.id) };
  expect(await smtp.send(changed, email())).toMatchObject({ state: 'sent' });
  await expect
    .poll(() => smtp.send(owner, email()).catch(({ code }) => code))
    .toMatchObject({ state: 'sent' });
});

test('the pause after a refused password doubles, up to five minutes, and starts again', async () => {
  const refuse = at('AUTH', say('535 5.7.8 No'));
  const server = await fake(refuse);
  const smtp = connected({ port: server.port });
  const owner = account();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const attempt = () => smtp.send(owner, email()).catch(({ code }) => code);
  const pauseOf = async (seconds: number) => {
    const before = server.state.connections;
    expect(await attempt()).toBe('mailbox_unavailable');
    now += seconds * 1_000 - 1;
    expect(await attempt()).toBe('mailbox_unavailable');
    expect(server.state.connections).toBe(before + 1);
    now += 1;
  };
  for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300]) await pauseOf(seconds);
  server.state.behaviour = () => false;
  expect(await attempt()).toMatchObject({ state: 'sent' });
  server.state.behaviour = refuse;
  await pauseOf(5);
  await pauseOf(10);
});

test('a server that never comes to an end is not waited for', async () => {
  // It says something all the time, so it is never silent.
  const timers: NodeJS.Timeout[] = [];
  const server = await fake(({ step, send }) => {
    if (step !== 'message') return false;
    timers.push(setInterval(() => send('250-Still looking'), 20));
    return true;
  });
  const smtp = connected({ port: server.port, answerMs: 5_000, maxSendMs: 300 });
  expect(await smtp.send(account(), email())).toEqual({ state: 'unknown' });
  for (const timer of timers) clearInterval(timer);
});

test('a long answer of the server is cut, and nothing is written to the console', async () => {
  const output = (['log', 'info', 'warn', 'error', 'debug'] as const).map((name) =>
    vi.spyOn(console, name),
  );
  const server = await fake(at('message', say(`554 ${'a'.repeat(2_000)}`)));
  const { errors } = await failure(connected({ port: server.port }).send(account(), email()));
  expect(errors[0].message).toHaveLength(500);
  for (const method of output) expect(method).not.toHaveBeenCalled();
});

test('a login that fails for a moment is not a wrong password', async () => {
  const server = await fake(at('AUTH', say('454 4.7.0 Temporary failure')));
  const smtp = connected({ port: server.port });
  const owner = account();
  expect((await failure(smtp.send(owner, email()))).code).toBe('mail_server_unavailable');
  server.state.behaviour = () => false;
  expect(await smtp.send(owner, email())).toMatchObject({ state: 'sent' });
});

test('a password that no key can decrypt never reaches the server', async () => {
  const server = await fake();
  const owner = { ...account(), password: secrets.encrypt('hunter2', randomUUID()) };
  const { code } = await failure(connected({ port: server.port }).send(owner, email()));
  expect(code).toBe('mailbox_unavailable');
  expect(server.state.connections).toBe(0);
});

test('with TLS required, nothing is sent to a server without it', async () => {
  const server = await fake();
  for (const tls of ['starttls', 'implicit'] as const) {
    const smtp = connected({ port: server.port, tls, limitMs: 500 });
    expect((await failure(smtp.send(account(), email()))).code).toBe('mail_server_unavailable');
  }
  expect(server.state.lines.join('\n')).not.toMatch(/AUTH|MAIL|RCPT/);
});

test('a real server is reached with TLS in both ways, if its certificate is valid', async () => {
  const { host, smtpPort, smtpTlsPort, ca, password } = mail;
  const owner = account(password);
  const ways = [
    { tls: 'starttls' as const, port: smtpPort },
    { tls: 'implicit' as const, port: smtpTlsPort },
  ];
  for (const way of ways) {
    const settings = { host, limitMs: 30_000, answerMs: 30_000, ...way };
    const sent = await connected({ ...settings, ca }).send(owner, email(['bob@example.test']));
    expect(sent).toEqual({ state: 'sent', rejected: [] });
    const refused = await failure(connected(settings).send(owner, email(['bob@example.test'])));
    expect(refused.code).toBe('mail_server_unavailable');
  }
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
  for (const way of ways) {
    const settings = { host, limitMs: 30_000, ...way };
    const refused = await failure(connected(settings).send(owner, email(['bob@example.test'])));
    expect(refused.code).toBe('mail_server_unavailable');
  }
});
