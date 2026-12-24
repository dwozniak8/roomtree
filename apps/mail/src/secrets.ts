import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGORITHM = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export interface Secrets {
  encrypt(password: string, mailboxId: string): string;
  /** Null when no key fits, and when the value was changed or belongs to another mailbox. */
  decrypt(stored: string, mailboxId: string): string | null;
  /** Whether the value was encrypted with the first key. */
  isCurrent(stored: string, mailboxId: string): boolean;
}

/**
 * Encrypts passwords with the first key and decrypts them with any. The ID of the mailbox is
 * authenticated too, so that a value copied to another row is useless there.
 */
export function createSecrets(keys: Buffer[]): Secrets {
  const [first] = keys;
  if (!first) throw new Error('At least one key is required');
  return {
    encrypt(password, mailboxId) {
      const nonce = randomBytes(NONCE_BYTES);
      const cipher = createCipheriv(ALGORITHM, first, nonce, { authTagLength: TAG_BYTES });
      cipher.setAAD(context(mailboxId));
      const encrypted = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
    },
    decrypt(stored, mailboxId) {
      for (const key of keys) {
        const password = open(key, stored, mailboxId);
        if (password !== null) return password;
      }
      return null;
    },
    isCurrent: (stored, mailboxId) => open(first, stored, mailboxId) !== null,
  };
}

function open(key: Buffer, stored: string, mailboxId: string): string | null {
  const bytes = Buffer.from(stored, 'base64');
  const start = NONCE_BYTES + TAG_BYTES;
  // Node would also accept a shorter tag, which is easier to guess.
  if (bytes.length < start) return null;
  const nonce = bytes.subarray(0, NONCE_BYTES);
  const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  decipher.setAAD(context(mailboxId)).setAuthTag(bytes.subarray(NONCE_BYTES, start));
  try {
    return Buffer.concat([decipher.update(bytes.subarray(start)), decipher.final()]).toString();
  } catch {
    return null;
  }
}

const context = (mailboxId: string) => Buffer.from(`mailbox ${mailboxId.toLowerCase()}`);
