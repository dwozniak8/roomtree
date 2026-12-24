import { Readable } from 'node:stream';
import { HttpError } from '@roomtree/service-kit';
import type { SMTPError } from 'nodemailer/lib/smtp-connection';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { Tls } from './config.js';
import { type Account, noAnswer, unavailable } from './imap.js';
import type { Secrets } from './secrets.js';

/** How long the server may take until it wants the text of a message. */
const LIMIT_MS = 30_000;
/** How long nothing may move after that. Some servers look for viruses before they answer. */
const ANSWER_MS = 60_000;
/** No message takes longer than this, so nothing is on its way any more after it. */
export const MAX_SEND_MS = 5 * 60_000;
/** The first pause after a refused password, see `imap.ts`. */
const REFUSED_MS = 5_000;
const MAX_REFUSED_MS = 5 * 60_000;
const CHUNK_BYTES = 64 * 1024;
const MAX_REASON = 500;

export interface SmtpSettings {
  host: string;
  port: number;
  tls: Tls;
  /** What this service calls itself. */
  name: string;
  /** The authority to trust instead of the usual ones, for tests. */
  ca?: string | undefined;
  limitMs?: number | undefined;
  answerMs?: number | undefined;
  maxSendMs?: number | undefined;
  refusedMs?: number | undefined;
}

export interface Outgoing {
  from: string;
  to: string[];
  message: Buffer;
  /** Runs right before the message is handed over. When it throws, nothing is sent. */
  confirm?: (() => Promise<void>) | undefined;
}

export interface Rejection {
  address: string;
  reason: string;
}

/** `unknown` when the server got the whole message, but its answer never came. */
export type Outcome = { state: 'sent'; rejected: Rejection[] } | { state: 'unknown' };

export interface Smtp {
  /** Sends a message once. When it throws, the server has not accepted the message for anyone. */
  send(account: Account, outgoing: Outgoing): Promise<Outcome>;
}

export function createSmtp(settings: SmtpSettings, secrets: Secrets): Smtp {
  const {
    limitMs = LIMIT_MS,
    answerMs = ANSWER_MS,
    maxSendMs = MAX_SEND_MS,
    refusedMs = REFUSED_MS,
  } = settings;
  /** Mailboxes whose password was refused the last time. */
  const refusals = new Map<string, { password: string; count: number; until: number }>();

  function connect(): SMTPConnection {
    const { host, port, tls, ca, name } = settings;
    return new SMTPConnection({
      host,
      port,
      name,
      secure: tls === 'implicit',
      // Without the first, a server without TLS would get the password in clear text.
      requireTLS: tls === 'starttls',
      ignoreTLS: tls === 'off',
      // Also when NODE_TLS_REJECT_UNAUTHORIZED turns the check off for the whole process.
      tls: { rejectUnauthorized: true, ...(ca && { ca }) },
      connectionTimeout: limitMs,
      greetingTimeout: limitMs,
      socketTimeout: answerMs,
      // Its log has addresses.
      logger: false,
    });
  }

  return {
    async send(account, { from, to, message, confirm }) {
      const refused = refusals.get(account.id);
      const isSame = refused?.password === account.password;
      if (isSame && performance.now() < refused.until) {
        throw unavailable(account, 'The password was refused before');
      }
      const pass = secrets.decrypt(account.password, account.id);
      if (pass === null) throw unavailable(account, 'No key can decrypt the password');

      const connection = connect();
      /**
       * Whether the server may have the whole message. The dot that ends it is only sent after the
       * last part was taken, so before that nothing can have been accepted.
       */
      let isComplete = false;
      const failed = Promise.withResolvers<never>();
      const lose = () => failed.reject(Object.assign(new Error(), { code: 'ETIMEDOUT' }));
      const starting = setTimeout(lose, limitMs);
      const running = setTimeout(lose, maxSendMs);
      function* chunks() {
        clearTimeout(starting);
        for (let start = 0; start < message.length; start += CHUNK_BYTES) {
          yield message.subarray(start, start + CHUNK_BYTES);
        }
        isComplete = true;
      }
      try {
        connection.on('error', failed.reject);
        // A reason, if there is one, comes right after it.
        connection.on('end', () => setImmediate(lose));
        const { username: user } = account;
        const step = <T>(run: (done: (error?: Error | null, result?: T) => void) => void) =>
          Promise.race([
            failed.promise,
            new Promise<T>((resolve, reject) => {
              run((error, result) => (error ? reject(error) : resolve(result as T)));
            }),
          ]);
        await step((done) => connection.connect(done));
        await step((done) => connection.login({ user, pass }, done));
        refusals.delete(account.id);
        if (confirm) {
          const confirmed = confirm().catch((cause) => {
            throw new HttpError('service_unavailable', { cause });
          });
          await Promise.race([failed.promise, confirmed]);
        }
        const envelope = { from, to, size: message.length, use8BitMime: true };
        const { rejectedErrors = [] } = await step<{ rejectedErrors?: SMTPError[] | undefined }>(
          (done) => connection.send(envelope, Readable.from(chunks(), { objectMode: false }), done),
        );
        return { state: 'sent', rejected: rejectedErrors.map(toRejection) };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        const { code, responseCode = 0, command, message: text } = error as SMTPError;
        const isRefusal = responseCode >= 400 && responseCode < 600;
        if (isComplete && !isRefusal) return { state: 'unknown' };
        if (isComplete || (isRefusal && (code === 'EENVELOPE' || code === 'EMESSAGE'))) {
          throw rejected(error as SMTPError);
        }
        // The server has announced its limit, and the package compares it with `size`.
        const [, limit] = (code === 'EMESSAGE' && /larger than allowed (\d+)$/.exec(text)) || [];
        if (limit) throw tooLarge(Number(limit));
        if (code === 'EAUTH' && responseCode === 535) {
          const count = (isSame ? refused.count : 0) + 1;
          const pause = Math.min(refusedMs * 2 ** (count - 1), MAX_REFUSED_MS);
          const until = performance.now() + pause;
          refusals.set(account.id, { password: account.password, count, until });
          throw unavailable(account, 'The server for outgoing mail refuses the password');
        }
        const reason = `SMTP_${code}_${command}`.replace(/\W/g, '_').slice(0, 60);
        throw noAnswer(Object.assign(new Error(), { code: reason }));
      } finally {
        clearTimeout(starting);
        clearTimeout(running);
        connection.close();
      }
    },
  };
}

export const tooLarge = (limit: number) =>
  new HttpError('message_too_large', {
    errors: [{ field: 'message', message: `At most ${limit} bytes` }],
  });

function rejected(error: SMTPError): HttpError {
  const recipients = error.rejectedErrors ?? [];
  return new HttpError('message_rejected', {
    errors: recipients.length
      ? recipients.map(toRejection).map(({ address, reason }) => ({
          field: 'to',
          message: `${address}: ${reason}`,
        }))
      : [{ field: 'message', message: reasonOf(error) }],
  });
}

const toRejection = (error: SMTPError): Rejection => ({
  address: error.recipient ?? '',
  reason: reasonOf(error),
});

/** What the server says. It is for the person who sends, and never for the log. */
const reasonOf = ({ response = '' }: SMTPError) =>
  response
    .replace(/[\p{Cc}\s]+/gu, ' ')
    .trim()
    .slice(0, MAX_REASON)
    .toWellFormed();
