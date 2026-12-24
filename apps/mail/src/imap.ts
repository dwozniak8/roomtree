import { HttpError } from '@roomtree/service-kit';
import { ImapFlow, type ImapFlowError } from 'imapflow';
import { Pool } from 'tarn';
import type { Tls } from './config.js';
import type { Secrets } from './secrets.js';

/** How long a request waits for the mail server, in total. */
const LIMIT_MS = 30_000;
/** Mail servers limit the connections of a mailbox. Every replica takes this many. */
const CONNECTIONS = 2;
const IDLE_MS = 60_000;
/**
 * Servers block addresses that try wrong passwords again and again, and we have only one. So the
 * pause doubles after each refusal. The first is short, because a server that reads its accounts
 * again can refuse the right password for some seconds.
 */
const REFUSED_MS = 5_000;
const MAX_REFUSED_MS = 5 * 60_000;
/** What an answer can have besides the text of a message: folders, numbers and structures. */
const OTHER_BYTES = 16 * 1024 * 1024;
/** Each takes about a hundred bytes of memory. Enough for a message of several thousand parts. */
const TOKENS = 200_000;
/** The command failed, but may work later (RFC 5530). */
const TEMPORARY = ['UNAVAILABLE', 'INUSE', 'LIMIT', 'SERVERBUG', 'CONTACTADMIN'];
/** Only these say something about the password. Old servers send no code. */
const WRONG_PASSWORD = ['', 'AUTHENTICATIONFAILED', 'AUTHORIZATIONFAILED', 'EXPIRED'];

const TOO_LARGE = [
  'BodyStructureTooLarge',
  'LineTooLarge',
  'LiteralTooLarge',
  'MAX_IMAP_NESTING_REACHED',
  'ResponseTooLarge',
  'TooManyTokens',
];

export interface ImapSettings {
  host: string;
  port: number;
  tls: Tls;
  maxMessageBytes: number;
  /** The authority to trust instead of the usual ones, for tests. */
  ca?: string | undefined;
  limitMs?: number | undefined;
  idleMs?: number | undefined;
  refusedMs?: number | undefined;
}

/** A mailbox as it is stored: its password is encrypted. */
export interface Account {
  id: string;
  username: string;
  password: string;
}

export interface Imap {
  /**
   * Runs `work` with a connection of this mailbox that nothing else uses meanwhile. Check access
   * before, every time: a connection stays open for the next request. `workMs` is for work that
   * takes longer than the usual limit.
   */
  use<T>(account: Account, work: (client: ImapFlow) => Promise<T>, workMs?: number): Promise<T>;
  /** Throws `mailbox_login_failed` when the server refuses the password. */
  signIn(username: string, password: string): Promise<void>;
  close(): Promise<void>;
}

interface Connections {
  pool: Pool<ImapFlow>;
  account: Account;
  isRefused: boolean;
  /** Refusals since the password worked for the last time. */
  refusals: number;
}

export function createImap(settings: ImapSettings, secrets: Secrets): Imap {
  const { limitMs = LIMIT_MS, idleMs = IDLE_MS, refusedMs = REFUSED_MS } = settings;
  const mailboxes = new Map<string, Connections>();
  const timers = new Set<NodeJS.Timeout>();

  function connectionsOf(account: Account): Connections {
    const known = mailboxes.get(account.id);
    const { username, password } = account;
    // The row is read for every request, so a change takes effect in every replica.
    if (known?.account.username === username && known.account.password === password) return known;
    const connections: Connections = {
      account,
      isRefused: false,
      refusals: 0,
      pool: new Pool<ImapFlow>({
        min: 0,
        max: CONNECTIONS,
        propagateCreateError: true,
        idleTimeoutMillis: idleMs,
        reapIntervalMillis: Math.min(idleMs, 1_000),
        acquireTimeoutMillis: limitMs,
        // Longer than the limit in `open`, which also closes the connection.
        createTimeoutMillis: limitMs * 2,
        create: async () => {
          const clear = secrets.decrypt(password, account.id);
          if (clear === null) throw unavailable(account, 'No key can decrypt the password');
          return open(settings, username, clear, limitMs);
        },
        validate: isUsable,
        destroy: (client) => client.close(),
      }),
    };
    connections.pool.on('destroySuccess', () => setImmediate(tidy, connections));
    mailboxes.set(account.id, connections);
    // Requests in progress finish with the old password.
    if (known) end(known);
    return connections;
  }

  /** Forgets a mailbox without connections, unless its password was refused. */
  function tidy(connections: Connections): void {
    const { pool, account, refusals } = connections;
    if (refusals || !pool.isEmpty() || mailboxes.get(account.id) !== connections) return;
    mailboxes.delete(account.id);
    end(connections);
  }

  function refuse(connections: Connections): void {
    connections.isRefused = true;
    const pause = Math.min(refusedMs * 2 ** connections.refusals, MAX_REFUSED_MS);
    connections.refusals += 1;
    const timer = setTimeout(() => {
      timers.delete(timer);
      connections.isRefused = false;
    }, pause);
    timers.add(timer);
  }

  return {
    async use(account, work, workMs = limitMs) {
      const connections = connectionsOf(account);
      if (connections.isRefused) throw unavailable(account, 'The password was refused before');
      const { pool } = connections;
      const deadline = AbortSignal.timeout(workMs);
      const acquiring = pool.acquire();
      let client: ImapFlow | undefined;
      try {
        client = await acquiring.promise;
        connections.refusals = 0;
        const result = await until(deadline, work(client));
        // Most commands then return an empty result instead of failing.
        if (!isUsable(client)) throw failures.get(client) ?? new Error();
        return result;
      } catch (error) {
        if (error instanceof HttpError) throw error;
        // Without a connection, the package returns less than its types promise.
        const isLost = client && !isUsable(client);
        // Nobody knows what the server will still send.
        client?.close();
        // A mistake of ours, not of the server.
        if (error instanceof TypeError && !('code' in error) && !isLost) throw error;
        if (isWrongPassword(error)) {
          if (!connections.isRefused) refuse(connections);
          throw unavailable(account, 'The mail server refuses the password');
        }
        throw noAnswer(error);
      } finally {
        if (client) pool.release(client);
        tidy(connections);
      }
    },

    async signIn(username, password) {
      try {
        const client = await open(settings, username, password, limitMs);
        client.close();
      } catch (error) {
        throw isWrongPassword(error) ? new HttpError('mailbox_login_failed') : noAnswer(error);
      }
    },

    async close() {
      for (const timer of timers) clearTimeout(timer);
      const all = [...mailboxes.values()];
      mailboxes.clear();
      await Promise.all(all.map(({ pool }) => pool.destroy()));
    },
  };
}

/** Closes the connections once they are not used any more. */
function end({ pool }: Connections): void {
  pool.destroy().catch(() => {});
}

/** The package still calls a connection usable after the server has said goodbye. */
export const isUsable = ({ usable, state, states }: ImapFlow) => usable && state !== states.LOGOUT;

/** Why a connection was lost. */
const failures = new WeakMap<ImapFlow, unknown>();

/** Opens a connection and signs in. */
async function open(
  { host, port, tls, ca, maxMessageBytes }: ImapSettings,
  user: string,
  pass: string,
  limitMs: number,
): Promise<ImapFlow> {
  const client = new ImapFlow({
    host,
    port,
    secure: tls === 'implicit',
    // Left out, a server without TLS would get the password in clear text.
    ...(tls !== 'implicit' && { doSTARTTLS: tls === 'starttls' }),
    // Also when NODE_TLS_REJECT_UNAUTHORIZED turns the check off for the whole process.
    tls: { rejectUnauthorized: true, ...(ca && { ca }) },
    auth: { user, pass },
    // Its log has addresses, subjects and the text of messages.
    logger: false,
    emitLogs: false,
    clientInfo: { name: 'Roomtree' },
    disableAutoIdle: true,
    connectionTimeout: limitMs,
    greetingTimeout: limitMs,
    maxLineLength: OTHER_BYTES,
    maxLiteralSize: maxMessageBytes + OTHER_BYTES,
    maxResponseSize: maxMessageBytes + 2 * OTHER_BYTES,
    maxResponseTokens: TOKENS,
  });
  // Without a listener, an error on an unused connection would stop the process.
  client.on('error', (error) => failures.set(client, error));
  try {
    await until(AbortSignal.timeout(limitMs), client.connect());
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}

/** Waits for `work`, but not longer than until the signal is aborted. */
function until<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

function isWrongPassword(error: unknown): boolean {
  const { authenticationFailed, serverResponseCode } = error as ImapFlowError;
  return authenticationFailed === true && WRONG_PASSWORD.includes(serverResponseCode ?? '');
}

/** Whether the server understood a command and refused it for good, as for a missing folder. */
export function isRefusedCommand(error: unknown): boolean {
  const { responseStatus, serverResponseCode } = error as ImapFlowError;
  return responseStatus === 'NO' && !TEMPORARY.includes(serverResponseCode ?? '');
}

/** Whether the server refused a command, for good or for now, and the connection still works. */
export function isRefusal(error: unknown): boolean {
  return ['NO', 'BAD'].includes(String((error as ImapFlowError).responseStatus));
}

/** Whether a folder is gone, or closed to the owner of the mailbox (RFC 5530). */
export function isNoAccess(error: unknown): boolean {
  const { responseStatus, serverResponseCode } = error as ImapFlowError;
  return responseStatus === 'NO' && ['NONEXISTENT', 'NOPERM'].includes(serverResponseCode ?? '');
}

/** Whether an answer was larger than the limits of a connection allow. */
export function isTooLarge(error: unknown): boolean {
  return TOO_LARGE.includes(String((error as ImapFlowError).code));
}

/** Names the mailbox, so that the log says which password has to be replaced. */
export function unavailable({ id }: Account, problem: string): HttpError {
  return new HttpError('mailbox_unavailable', { cause: new Error(`${problem}: mailbox ${id}`) });
}

/**
 * Keeps only the code of an error. Its text comes from the server and can contain anything, such
 * as the address, a subject or the password.
 */
export function noAnswer(error: unknown): HttpError {
  const { code, name } = error as ImapFlowError;
  const reason = typeof code === 'string' && /^\w{1,60}$/.test(code) ? code : name;
  return new HttpError('mail_server_unavailable', { cause: new Error(reason) });
}
