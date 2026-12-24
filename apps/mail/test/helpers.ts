import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { consumeEvents, createDatabase, migrate, registerConsumer } from '@roomtree/core';
import { createApp, loadConfig } from '@roomtree/service-kit';
import { createIssuer, emptyDatabase, ISSUER } from '@roomtree/testing';
import { ImapFlow } from 'imapflow';
import { inject, vi } from 'vitest';
import type { Installation } from '../../drive/test/helpers.js';
import { mailVariables } from '../src/config.js';
import { connect } from '../src/connect.js';
import type { DriveSettings } from '../src/drive.js';
import type { Imap, ImapSettings } from '../src/imap.js';
import { handleCoreEvent, renewPasswords } from '../src/mailboxes.js';
import { migrationsFolder } from '../src/migrations.js';
import { mailRoutes } from '../src/routes.js';
import { deleteOldSends } from '../src/sending.js';
import type { SmtpSettings } from '../src/smtp.js';

export const KEY = 'test-server-key';
export const server = inject('mail');

export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
// biome-ignore lint/suspicious/noExplicitAny: the body of any response.
export type Response = { status: number; body: any };
export type Call = (method: Method, url: string, body?: object) => Promise<Response>;

export interface TestOptions {
  env?: NodeJS.ProcessEnv;
  settings?: Partial<ImapSettings>;
  smtp?: Partial<SmtpSettings>;
  /** Databases of an earlier service, which this one continues with. */
  databases?: { coreUrl: string; ownUrl: string };
  /** Of the drive that this service uses. */
  installation?: Installation;
  drive?: Partial<DriveSettings>;
}

/** The mail service on its own databases, connected to a real mail server. */
export async function testMail(options: TestOptions = {}) {
  const { env, settings, smtp, databases, installation, drive } = options;
  const { coreUrl, ownUrl } = databases ?? {
    coreUrl: installation?.coreUrl ?? (await emptyDatabase()),
    ownUrl: await emptyDatabase(),
  };
  const issuer = installation?.issuer ?? (await createIssuer());
  const core = createDatabase(coreUrl);
  const db = createDatabase(ownUrl);
  await Promise.all([migrate(core), migrate(db, migrationsFolder)]);
  await registerConsumer(core, 'mail');
  const variables: NodeJS.ProcessEnv = {
    CORE_DATABASE_URL: coreUrl,
    DATABASE_URL: ownUrl,
    PUBLIC_URL: 'https://mail.example.com',
    JWT_ISSUER: ISSUER,
    JWT_PUBLIC_KEY: issuer.publicKeyPem,
    SERVER_KEY_HASHES: createHash('sha256').update(KEY).digest('hex'),
    LOG_LEVEL: 'trace',
    IMAP_HOST: server.host,
    IMAP_PORT: String(server.port),
    SMTP_HOST: server.host,
    SMTP_PORT: String(server.smtpPort),
    MAIL_ENCRYPTION_KEYS: randomBytes(32).toString('base64'),
    ...env,
  };
  const config = loadConfig(variables, { ownDatabase: true, variables: mailVariables });
  const connected = await connect(
    config,
    { ca: server.ca, ...settings },
    { ca: server.ca, ...smtp },
    drive,
  );
  const logs: string[] = [];
  const app = await createApp({
    name: 'mail',
    version: '0.0.0',
    config,
    db: core,
    ownDb: db,
    routes: mailRoutes(core, db, connected),
    logStream: { write: (line) => logs.push(line) },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  const send = (headers: Record<string, string>, method: Method, url: string, body?: object) =>
    fetch(origin + url, {
      method,
      headers: { ...headers, ...(body && { 'content-type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    });
  const read = async (response: globalThis.Response): Promise<Response> => {
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  };

  const serverKey: Call = async (...call) => read(await send({ 'x-roomtree-key': KEY }, ...call));

  /** A person whose tokens are limited to the space `externalId`. */
  function person(sub: string, externalId: string) {
    const token = () => issuer.sign({ sub, name: sub, roomId: externalId });
    const headers = async () => ({ authorization: `Bearer ${await token()}` });
    const raw = async (url: string) => send(await headers(), 'GET', url);
    const call: Call = async (...request) => read(await send(await headers(), ...request));
    return Object.assign(call, { raw, token });
  }

  /** A new space whose people have the given roles, and a public room in it. */
  async function space(roles: Record<string, string>) {
    const externalId = `space-${randomUUID()}`;
    const created = await serverKey('POST', '/v1/spaces', { name: externalId, externalId });
    const id: string = created.body.id;
    for (const [userId, role] of Object.entries(roles)) {
      await serverKey('PUT', `/v1/users/${userId}`, { name: userId });
      await serverKey('PUT', `/v1/rooms/${id}/members/${userId}`, { role });
    }
    const child = await serverKey('POST', `/v1/rooms/${id}/children`, { name: 'General' });
    const room: string = child.body.id;
    return { id, externalId, room, as: (sub: string) => person(sub, externalId) };
  }

  /** Assigns a new mailbox of the real server. */
  async function assign(
    spaceId: string,
    owner: { userId: string } | { roomId: string },
    { name }: { name?: string } = {},
  ) {
    const address = `${randomUUID()}@example.test`;
    const { password } = server;
    const body = { spaceId, ...owner, address, password, ...(name && { name }) };
    const created = await serverKey('POST', '/v1/mailboxes', body);
    if (created.status !== 201) throw new Error(JSON.stringify(created));
    return { id: created.body.id as string, address, url: `/v1/mailboxes/${created.body.id}` };
  }

  return {
    document: () => app.swagger({ yaml: true }),
    origin,
    databases: { coreUrl, ownUrl },
    keys: variables.MAIL_ENCRYPTION_KEYS as string,
    publicKey: variables.JWT_PUBLIC_KEY as string,
    db,
    connected,
    logs,
    server: serverKey,
    space,
    assign,
    renew: () => renewPasswords(db, connected.secrets),
    deleteOldSends: () => deleteOldSends(db),
    /** Handles the waiting events of core, as the running service does every second. */
    handleEvents: async () => {
      while (await consumeEvents(core, 'mail', (event) => handleCoreEvent(event, db)));
    },
    close: async () => {
      // After a cancelled download, `fetch` opens a connection that it may never use.
      app.server.closeAllConnections();
      await app.close();
      await Promise.all([core.$client.end(), db.$client.end()]);
    },
  };
}

export type TestMail = Awaited<ReturnType<typeof testMail>>;

/** Opens a mailbox as another program would, to prepare or change what is in it. */
export async function outside<T>(address: string, work: (client: ImapFlow) => Promise<T>) {
  const client = new ImapFlow({
    host: server.host,
    port: server.port,
    secure: false,
    doSTARTTLS: true,
    tls: { ca: server.ca },
    auth: { user: address, pass: server.password },
    logger: false,
    disableAutoIdle: true,
  });
  client.on('error', () => {});
  await client.connect();
  try {
    return await work(client);
  } finally {
    client.close();
  }
}

/** Changes each connection of the service before its next use, until mocks are restored. */
export function changeClients(imap: Imap, change: (client: ImapFlow) => void) {
  const changed = new WeakSet<ImapFlow>();
  const use = imap.use.bind(imap);
  vi.spyOn(imap, 'use').mockImplementation((account, work, limit) =>
    use(
      account,
      (client) => {
        if (!changed.has(client)) change(client);
        changed.add(client);
        return work(client);
      },
      limit,
    ),
  );
}

interface Delivery {
  folder?: string;
  flags?: string[];
  date?: Date;
}

/** Puts a message into a mailbox. Each line gets the line break of an email. */
export const deliver = (
  address: string,
  message: string | Buffer,
  { folder = 'INBOX', flags = [], date = new Date() }: Delivery = {},
) =>
  outside(address, async (client) => {
    if (folder !== 'INBOX') await client.mailboxCreate(folder);
    const content = typeof message === 'string' ? message.replace(/\r?\n/g, '\r\n') : message;
    await client.append(folder, content, flags, date);
  });

/** The sources of all messages in a folder, the first to arrive at the beginning. */
export const sources = (address: string, folder = 'INBOX') =>
  outside(address, async (client) => {
    const { exists } = await client.mailboxOpen(folder, { readOnly: true });
    const found = exists ? await client.fetchAll('1:*', { source: true, flags: true }) : [];
    return found.map(({ source, flags }) => ({
      text: (source as Buffer).toString('latin1'),
      flags: [...(flags ?? [])].filter((flag) => flag !== '\\Recent').sort(),
    }));
  });

export const plain = (subject: string, text = 'Hello', id = `<${randomUUID()}@example.com>`) =>
  [
    'From: Bob <bob@example.com>',
    'To: Ada <ada@example.com>',
    `Subject: ${subject}`,
    `Message-ID: ${id}`,
    'Date: Thu, 01 Jan 2026 10:00:00 +0000',
    'Content-Type: text/plain; charset=utf-8',
    '',
    text,
  ].join('\n');
