import { isIP } from 'node:net';
import { z } from 'zod';

const MB = 1024 * 1024;
/** The ports that use TLS from the start. */
const IMPLICIT_TLS_PORTS = { imap: 993, smtp: 465 };
const KEY_BYTES = 32;

const wholeNumber = (maximum: number) => {
  const message = `must be a whole number from 1 to ${maximum}`;
  return z.coerce.number(message).int(message).min(1, message).max(maximum, message);
};

const hostName = z
  .string('is required')
  .refine(
    (host) => isIP(host) || /^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/i.test(host),
    'must be a host name or an IP address',
  );

/** The address of another service. Paths are added to it, so nothing can follow the path. */
const serviceUrl = z
  .url({ protocol: /^https?$/, abort: true, error: 'must be an http(s) URL' })
  .refine((url) => {
    const { username, password, search, hash } = new URL(url);
    return !(username || password || search || hash);
  }, 'must be an address without a user, a query or a fragment');

/**
 * - `implicit`: from the first byte
 * - `starttls`: before anything else is sent, and the connection is closed if that fails
 * - `off`: never, so that the password can be read on the way
 */
export type Tls = 'implicit' | 'starttls' | 'off';

/** The variables that only mail has. Messages never include the value, because it may be a secret. */
export const mailVariables = z
  .object({
    IMAP_HOST: hostName,
    IMAP_PORT: wholeNumber(65_535).default(IMPLICIT_TLS_PORTS.imap),
    SMTP_HOST: hostName,
    SMTP_PORT: wholeNumber(65_535).default(IMPLICIT_TLS_PORTS.smtp),
    MAIL_ENCRYPTION_KEYS: z.string('is required').transform(parseKeys),
    MAIL_TLS: z.enum(['required', 'off'], 'must be required or off').default('required'),
    // For one that is displayed, its text; for one that is sent, all of it. It is in memory then.
    MAX_MESSAGE_BYTES: wholeNumber(100 * MB).default(25 * MB),
    DRIVE_URL: serviceUrl.optional(),
  })
  .transform((env) => {
    const tls = (port: number, implicit: number): Tls => {
      if (env.MAIL_TLS === 'off') return 'off';
      return port === implicit ? 'implicit' : 'starttls';
    };
    const { IMAP_HOST, IMAP_PORT, SMTP_HOST, SMTP_PORT } = env;
    return {
      imap: { host: IMAP_HOST, port: IMAP_PORT, tls: tls(IMAP_PORT, IMPLICIT_TLS_PORTS.imap) },
      smtp: { host: SMTP_HOST, port: SMTP_PORT, tls: tls(SMTP_PORT, IMPLICIT_TLS_PORTS.smtp) },
      /** The first one encrypts, and each of them can decrypt. */
      encryptionKeys: env.MAIL_ENCRYPTION_KEYS,
      maxMessageBytes: env.MAX_MESSAGE_BYTES,
      /** Undefined without files from drive. */
      driveUrl: env.DRIVE_URL,
    };
  });

export type MailConfig = z.output<typeof mailVariables>;

function parseKeys(value: string, context: z.RefinementCtx): Buffer[] {
  const keys = value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    // Node ignores characters that are not Base64, so only an exact copy is accepted.
    .map((item) => ({ item, key: Buffer.from(item, 'base64') }));
  const isValid = ({ item, key }: (typeof keys)[number]) =>
    key.length === KEY_BYTES && key.toString('base64') === item;
  if (keys.length && keys.every(isValid)) return keys.map(({ key }) => key);
  context.addIssue('must contain keys of 32 bytes in Base64, separated by commas');
  return z.NEVER;
}
