import type { Config } from '@roomtree/service-kit';
import type { MailConfig } from './config.js';
import { createDrive, type Drive, type DriveSettings } from './drive.js';
import { createImap, type Imap, type ImapSettings } from './imap.js';
import { createPlaces, type Places } from './places.js';
import { createReader, type Reader } from './reader.js';
import { createSecrets, type Secrets } from './secrets.js';
import { createSmtp, type Smtp, type SmtpSettings } from './smtp.js';

/**
 * A message has its place from when its attachments are loaded until its copy is saved, and an
 * attachment while it is copied to drive.
 */
const PLACES = { perMailbox: 2, waitMs: 30_000 };

/** What mail needs besides its databases. */
export interface Connected {
  imap: Imap;
  reader: Reader;
  smtp: Smtp;
  /** For sending and saving, by the size. */
  places: { small: Places; large: Places };
  secrets: Secrets;
  maxMessageBytes: number;
  /** Undefined when the configuration has no address of drive. */
  drive: Drive | undefined;
}

/** Does not check the mail server and drive: while they are down, the service starts and says so. */
export async function connect(
  { own, publicUrl }: Config<MailConfig>,
  settings: Partial<ImapSettings> = {},
  outgoing: Partial<SmtpSettings> = {},
  files: Partial<DriveSettings> = {},
): Promise<Connected> {
  const { maxMessageBytes } = own;
  const secrets = createSecrets(own.encryptionKeys);
  const imap = createImap({ ...own.imap, maxMessageBytes, ...settings }, secrets);
  const smtp = createSmtp({ ...own.smtp, name: new URL(publicUrl).hostname, ...outgoing }, secrets);
  const places = {
    small: createPlaces({ ...PLACES, atOnce: 20, queue: 200 }),
    large: createPlaces({ ...PLACES, atOnce: 4, queue: 20 }),
  };
  const drive =
    own.driveUrl === undefined ? undefined : createDrive({ url: own.driveUrl, ...files });
  return { imap, reader: createReader(), smtp, places, secrets, maxMessageBytes, drive };
}
