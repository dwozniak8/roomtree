import { isIP } from 'node:net';
import { z } from 'zod';

const MB = 1024 * 1024;
const IMPLICIT_TLS_PORT = 993;
const KEY_BYTES = 32;

const wholeNumber = (maximum: number) => {
  const message = `must be a whole number from 1 to ${maximum}`;
  return z.coerce.number(message).int(message).min(1, message).max(maximum, message);
};

/**
 * - `implicit`: from the first byte
 * - `starttls`: before anything else is sent, and the connection is closed if that fails
 * - `off`: never, so that the password can be read on the way
 */
export type Tls = 'implicit' | 'starttls' | 'off';

/** The variables that only mail has. Messages never include the value, because it may be a secret. */
export const mailVariables = z
  .object({
    IMAP_HOST: z
      .string('is required')
      .refine(
        (host) => isIP(host) || /^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/i.test(host),
        'must be a host name or an IP address',
      ),
    IMAP_PORT: wholeNumber(65_535).default(IMPLICIT_TLS_PORT),
    MAIL_ENCRYPTION_KEYS: z.string('is required').transform(parseKeys),
    MAIL_TLS: z.enum(['required', 'off'], 'must be required or off').default('required'),
    // The whole text of a message is in memory while it is prepared for display.
    MAX_MESSAGE_BYTES: wholeNumber(100 * MB).default(25 * MB),
  })
  .transform((env) => {
    const secured: Tls = env.IMAP_PORT === IMPLICIT_TLS_PORT ? 'implicit' : 'starttls';
    const tls: Tls = env.MAIL_TLS === 'off' ? 'off' : secured;
    return {
      imap: { host: env.IMAP_HOST, port: env.IMAP_PORT, tls },
      /** The first one encrypts, and each of them can decrypt. */
      encryptionKeys: env.MAIL_ENCRYPTION_KEYS,
      maxMessageBytes: env.MAX_MESSAGE_BYTES,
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
