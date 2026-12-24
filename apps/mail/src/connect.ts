import type { Config } from '@roomtree/service-kit';
import type { MailConfig } from './config.js';
import { createImap, type Imap, type ImapSettings } from './imap.js';
import { createReader, type Reader } from './reader.js';
import { createSecrets, type Secrets } from './secrets.js';

/** What mail needs besides its databases. */
export interface Connected {
  imap: Imap;
  reader: Reader;
  secrets: Secrets;
  maxMessageBytes: number;
}

/** Does not check the mail server: while it is down, the service starts and says so. */
export async function connect(
  { own }: Config<MailConfig>,
  settings: Partial<ImapSettings> = {},
): Promise<Connected> {
  const { maxMessageBytes } = own;
  const secrets = createSecrets(own.encryptionKeys);
  const imap = createImap({ ...own.imap, maxMessageBytes, ...settings }, secrets);
  return { imap, reader: createReader(), secrets, maxMessageBytes };
}
