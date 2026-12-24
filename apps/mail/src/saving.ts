import { createHash } from 'node:crypto';
import { HttpError } from '@roomtree/service-kit';
import { driveOf } from './drive.js';
import { type Mail, reopenMailbox } from './mailboxes.js';
import { getAttachment } from './messages.js';
import { placesFor } from './places.js';
import type { Sender } from './sending.js';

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
  const reopen = () => reopenMailbox(mail, actor, mailboxId);
  const load = async () => {
    const mailbox = await reopen();
    return { mailbox, ...(await getAttachment(mail, mailbox, messageId, partId, reopen)) };
  };

  // Drive wants to know the exact size first, and the mail server does not. So the attachment is
  // loaded twice, because keeping it in memory would need a limit of our own.
  const { mailbox, attachment, content } = await load();
  const place = await mail.places[placesFor(attachment.size)].take(mailbox.id);
  try {
    const { size, sha256 } = await measure(content as AsyncIterable<Buffer>, drive.contentMs);
    const { name, type: contentType } = attachment;
    const file = { ...target, name, contentType, size, sha256 };
    return await drive.save(token, file, (await load()).content, log);
  } finally {
    place.release();
  }
}

async function measure(content: AsyncIterable<Buffer>, limitMs: number) {
  const hash = createHash('sha256');
  const startedAt = performance.now();
  let size = 0;
  for await (const chunk of content) {
    if (performance.now() - startedAt > limitMs) {
      const cause = new Error('Loading the attachment takes too long');
      throw new HttpError('mail_server_unavailable', { cause });
    }
    hash.update(chunk);
    size += chunk.length;
  }
  return { size, sha256: hash.digest('hex') };
}
