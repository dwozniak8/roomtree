import { createHash } from 'node:crypto';
import { HttpError } from '@roomtree/service-kit';
import { driveOf } from './drive.js';
import { type Mail, openMailbox, reopenMailbox } from './mailboxes.js';
import { getAttachment } from './messages.js';
import type { Sender } from './sending.js';

/** How long the mail server can take to show how large an attachment is. */
const MEASURE_MS = 45_000;

interface Place {
  mailboxId: string;
  messageId: string;
  partId: string;
}

interface Target {
  roomId: string;
  folderId?: string | null | undefined;
}

type Log = Parameters<ReturnType<typeof driveOf>['save']>[3];

/** Copies a received attachment to a room, as the person. Returns the ID of the new file. */
export async function saveAttachment(
  mail: Mail,
  { actor, token }: Sender,
  { mailboxId, messageId, partId }: Place,
  target: Target,
  log: Log,
): Promise<string> {
  const drive = driveOf(mail);
  const mailbox = await openMailbox(mail, actor, mailboxId);
  const load = () =>
    getAttachment(mail, mailbox, messageId, partId, () => reopenMailbox(mail, actor, mailboxId));

  // Drive wants to know the exact size first, and the mail server does not. So the attachment is
  // loaded twice, because keeping it in memory would need a limit of our own.
  const { attachment, content } = await load();
  const hash = createHash('sha256');
  const startedAt = performance.now();
  let size = 0;
  for await (const chunk of content as AsyncIterable<Buffer>) {
    if (performance.now() - startedAt > MEASURE_MS) {
      const cause = new Error('Loading the attachment takes too long');
      throw new HttpError('mail_server_unavailable', { cause });
    }
    hash.update(chunk);
    size += chunk.length;
  }
  const { name, type: contentType } = attachment;
  const file = { ...target, name, contentType, size, sha256: hash.digest('hex') };
  return drive.save(token, file, (await load()).content, log);
}
