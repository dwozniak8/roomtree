import type { Readable } from 'node:stream';
import MailComposer from 'nodemailer/lib/mail-composer';
import MimeNode from 'nodemailer/lib/mime-node';
import type { Person } from './parse.js';
import { tooLarge } from './smtp.js';

export interface OutgoingAttachment {
  name: string;
  type: string;
  /** Only for an image that the HTML shows. */
  contentId: string | null;
  content: Readable;
}

export interface Draft {
  from: Person;
  to: Person[];
  cc: Person[];
  bcc: Person[];
  subject: string;
  text: string | undefined;
  html: string | undefined;
  messageId: string;
  inReplyTo: string | undefined;
  references: string[];
  attachments: OutgoingAttachment[];
}

export interface Composed {
  /** What everyone gets. */
  message: Buffer;
  /** The same for the sender, who also sees the hidden recipients. */
  copy: Buffer;
}

/** The package would load these from the disk or the internet. No request can get here with one. */
export const NO_ACCESS = { disableFileAccess: true, disableUrlAccess: true };

/** Writes a message. Throws `message_too_large` as soon as it has more than `maxBytes`. */
export async function compose(
  { bcc, inReplyTo, references, attachments, ...draft }: Draft,
  maxBytes: number,
): Promise<Composed> {
  const node = new MailComposer({
    ...draft,
    ...NO_ACCESS,
    ...(inReplyTo && { inReplyTo }),
    ...(references.length && { references }),
    attachments: attachments.map(({ name, type, contentId, content }) => ({
      ...NO_ACCESS,
      filename: name,
      // As a message it would have to be sent as it is, with whatever a stranger wrote into it.
      contentType: /^(message|multipart)\//.test(type) ? 'application/octet-stream' : type,
      contentDisposition: contentId === null ? ('attachment' as const) : ('inline' as const),
      ...(contentId !== null && { cid: contentId }),
      content,
    })),
  }).compile();
  const hidden = bcc.length ? bccHeader(bcc) : Buffer.alloc(0);
  const chunks = [hidden];
  let size = 0;
  try {
    for await (const chunk of node.createReadStream() as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw tooLarge(maxBytes);
      chunks.push(chunk);
    }
  } finally {
    // Nothing is loading any more when this returns, also after an error.
    await Promise.all(attachments.map(({ content }) => close(content)));
  }
  const copy = Buffer.concat(chunks);
  return { message: copy.subarray(hidden.length), copy };
}

const close = (content: Readable) =>
  content.closed !== false ||
  new Promise((resolve) => {
    // The package has stopped listening.
    content.on('error', () => {});
    content.once('close', resolve).destroy();
  });

function bccHeader(bcc: Person[]): Buffer {
  const node = new MimeNode('text/plain', { ...NO_ACCESS, keepBcc: true });
  const headers = node.setHeader('Bcc', bcc).buildHeaders();
  const [line = ''] = /^Bcc: .*(\r\n[ \t].*)*/m.exec(headers) ?? [];
  return Buffer.from(`${line}\r\n`);
}
