import { randomUUID } from 'node:crypto';
import type { Database } from '@roomtree/core';
import type { File } from '@roomtree/sdk/drive';
import { HttpError } from '@roomtree/service-kit';
import { and, eq, getTableColumns, lt, not, sql } from 'drizzle-orm';
import { type Composed, compose, type OutgoingAttachment } from './compose.js';
import { type Drive, driveOf, type Reference } from './drive.js';
import { decodePosition, encodeReference, isMessageId, type Position } from './ids.js';
import { type Mail, type Mailbox, openToChange, reopenToChange, type User } from './mailboxes.js';
import { locate, openAt, openFolders, readAttachment } from './messages.js';
import type { Header, Person } from './parse.js';
import { sends } from './schema.js';
import { MAX_SEND_MS, type Outcome, tooLarge } from './smtp.js';
import type { Attachment, Structure } from './structure.js';

/** Above this size, only a few messages are in memory at once. */
const LARGE_BYTES = 1024 * 1024;
/** How long after saving the `clientId` a message can still be handed over. */
const HANDOVER_MS = 60_000;
/** After this time, a message that is still being sent has lost its replica. */
const LOST_MS = HANDOVER_MS + MAX_SEND_MS;
const KEPT_DAYS = 30;
/** Saving a large copy takes longer than other commands. */
const SAVE_MS = 60_000;
const CONTENT_ID = /^[\w!#$%&'*+/=?^`{|}~.@-]+$/;

export interface NewMessage {
  clientId: string;
  to: Recipient[];
  cc: Recipient[];
  bcc: Recipient[];
  subject: string;
  text?: string | undefined;
  html?: string | undefined;
  answers?: string | undefined;
  forwards?: string | undefined;
  attachments: Reference[];
}

/** The person who sends, and their token for the files from drive. */
export interface Sender {
  actor: User;
  token: string;
}

export interface Recipient {
  name?: string | undefined;
  address: string;
}

export interface Send {
  clientId: string;
  state: 'sending' | 'sent' | 'unknown';
  reference: string | null;
  savedToSent: boolean | null;
  rejected: { address: string; reason: string | null }[];
}

interface Log {
  info(details: object, message: string): void;
  warn(details: object, message: string): void;
}

type Key = Pick<typeof sends.$inferSelect, 'mailboxId' | 'authorId' | 'clientId'>;
type Row = typeof sends.$inferSelect;

/**
 * Sends a message, unless the same person has used the `clientId` in this mailbox before: then
 * `isNew` is false, and the result is the one of the first request.
 */
export async function sendMessage(
  mail: Mail,
  { actor, token }: Sender,
  mailboxId: string,
  input: NewMessage,
  log: Log,
): Promise<{ isNew: boolean; send: Send }> {
  const { db, reader, secrets, maxMessageBytes } = mail;
  const mailbox = await openToChange(mail, actor, mailboxId);
  const { clientId, ...content } = input;
  const key = { mailboxId: mailbox.id, authorId: actor.userId, clientId };
  // Validation has put the fields into a fixed order.
  const text = JSON.stringify(content);
  const recipients = distinct([...input.to, ...input.cc, ...input.bcc]);
  const repeat = (row: Row) => {
    if (!secrets.matches(row.fingerprint, text)) throw new HttpError('client_id_conflict');
    return { isNew: false, send: toSend(row, recipients) };
  };
  const earlier = await findSend(db, key);
  if (earlier) return repeat(earlier);

  const files = input.attachments.length ? await driveOf(mail).find(token, input.attachments) : [];
  const cleaned = input.html === undefined ? undefined : await reader.outgoing(input.html);
  // Before anything is saved, so a wrong password or a missing original is only an error.
  const { sentFolder, original } = await prepare(mail, mailbox, input, cleaned?.contentIds ?? []);
  const size = sum([
    Buffer.byteLength(text),
    // The mail server knows only about how large they are, so this is the least they can be.
    ...(original?.attachments ?? []).map(({ size }) => size),
    ...files.map(({ size }) => encodedSize(size)),
  ]);
  // Before anything is loaded, because this one can never fit.
  if (size > maxMessageBytes) throw tooLarge(maxMessageBytes);

  const place = await mail.places[size > LARGE_BYTES ? 'large' : 'small'].take(mailbox.id);
  try {
    const messageId = `<${randomUUID()}@${mailbox.address.split('@').at(-1)}>`;
    const composed = await compose(
      {
        // Unlike the names in a request, this one can have line breaks.
        from: { name: mailbox.name?.replace(/\p{Cc}+/gu, ' ') ?? '', address: mailbox.address },
        to: input.to.map(toPerson),
        cc: input.cc.map(toPerson),
        bcc: input.bcc.map(toPerson),
        subject: input.subject,
        text: input.text ?? (cleaned ? undefined : ''),
        html: cleaned?.html,
        messageId,
        ...conversation(input.answers === undefined ? undefined : original?.header),
        attachments: [
          ...(original ? load(mail, mailbox, original) : []),
          ...(files.length ? loadFiles(driveOf(mail), token, files) : []),
        ],
      },
      maxMessageBytes,
    );
    // Preparing it can take long. From here on, the message is sent whatever happens to the access.
    const current = await reopenToChange(mail, actor, mailbox.id);
    const fingerprint = secrets.fingerprint(text);
    const [claimed] = await db
      .insert(sends)
      .values({ ...key, fingerprint, messageId, state: 'sending' })
      .onConflictDoNothing()
      .returning();
    if (!claimed) {
      const first = await findSend(db, key);
      // It was sent by another request, which has failed meanwhile.
      if (!first) throw new HttpError('service_unavailable');
      return repeat(first);
    }
    const answers = input.answers === undefined ? undefined : original?.position;
    const settled = await deliver(mail, current, claimed, composed, {
      recipients,
      sentFolder,
      answers,
      log,
    });
    return { isNew: true, send: settled };
  } finally {
    place.release();
  }
}

interface Delivery {
  recipients: string[];
  sentFolder: string | undefined;
  answers: Position | undefined;
  log: Log;
}

/** Sends a message whose `clientId` is saved, and saves how that ended. */
async function deliver(
  mail: Mail,
  mailbox: Mailbox,
  row: Row,
  { message, copy }: Composed,
  { recipients, sentFolder, answers, log }: Delivery,
): Promise<Send> {
  const { db, smtp } = mail;
  const isRow = isKey(row);
  const startedAt = performance.now();
  const details = {
    mailboxId: mailbox.id,
    messageBytes: message.length,
    recipients: recipients.length,
  };
  const duration = () => ({ durationMs: Math.round(performance.now() - startedAt) });
  /** The answer is right even if the row is not. It then says `unknown` later, which is safe. */
  const save = (values: Partial<Row>) =>
    db
      .update(sends)
      .set(values)
      .where(isRow)
      .catch(() => log.warn(details, 'mail_state_not_saved'));

  /** This process may have been stopped for a while, and somebody else has said `unknown`. */
  const confirm = async () => {
    const [current] = await db
      .select({ isLate: isOlder(HANDOVER_MS) })
      .from(sends)
      .where(isRow);
    if (current?.isLate !== false) throw new Error('The message was saved too long ago');
  };

  let outcome: Outcome;
  try {
    const envelope = { from: mailbox.address, to: recipients };
    outcome = await smtp.send(mailbox, { ...envelope, message, confirm });
  } catch (error) {
    // Nothing was sent, so the `clientId` can be used again, unless somebody has heard `unknown`.
    await db
      .delete(sends)
      .where(and(isRow, not(isOlder(LOST_MS))))
      .catch(() => log.warn(details, 'mail_state_not_saved'));
    const code = error instanceof HttpError ? error.code : 'internal_error';
    log.info({ ...details, ...duration(), code }, 'mail_not_sent');
    throw error;
  }
  const { state } = outcome;
  const refused = outcome.state === 'sent' ? outcome.rejected : [];
  const placeOf = (address: string) =>
    recipients.findIndex((recipient) => recipient.toLowerCase() === address.toLowerCase());
  const rejected = refused.map(({ address }) => placeOf(address)).filter((place) => place >= 0);
  const savedToSent = state === 'sent' ? null : false;
  await save({ state, rejected, savedToSent });
  log.info({ ...details, ...duration(), state, rejected: rejected.length }, 'mail_sent');
  const sent = toSend({ ...row, state, rejected, savedToSent }, recipients);
  if (state !== 'sent') return sent;

  const attempt = async (work: () => Promise<unknown>, problem: string) => {
    try {
      await work();
      return true;
    } catch {
      log.warn(details, problem);
      return false;
    }
  };
  const isSaved =
    sentFolder !== undefined &&
    (await attempt(
      () =>
        mail.imap.use(mailbox, (client) => client.append(sentFolder, copy, ['\\Seen']), SAVE_MS),
      'mail_copy_not_saved',
    ));
  await save({ savedToSent: isSaved });
  if (answers) await attempt(() => markAnswered(mail, mailbox, answers), 'mail_answer_not_marked');
  return {
    ...sent,
    savedToSent: isSaved,
    rejected: sent.rejected.map(({ address }) => ({
      address,
      reason:
        refused.find((one) => one.address.toLowerCase() === address.toLowerCase())?.reason ?? null,
    })),
  };
}

const markAnswered = ({ imap }: Mail, mailbox: Mailbox, position: Position) =>
  imap.use(mailbox, async (client) => {
    await openAt(client, position, { readOnly: false });
    const range = String(position.uid);
    if (!(await client.messageFlagsAdd(range, ['\\Answered'], { uid: true }))) throw new Error();
  });

interface Original {
  position: Position;
  header: Header;
  structure: Structure;
  /** Those that go with the new message. */
  attachments: Attachment[];
}

async function prepare(
  { imap, reader }: Mail,
  mailbox: Mailbox,
  { answers, forwards }: NewMessage,
  contentIds: string[],
): Promise<{ sentFolder: string | undefined; original: Original | undefined }> {
  const id = answers ?? forwards;
  const position = id === undefined ? undefined : decodePosition(id);
  if (position === null) throw new HttpError('message_not_found');
  const { folders, located } = await imap.use(mailbox, async (client) => ({
    folders: await openFolders(client),
    located: position && (await locate(client, position)),
  }));
  const sentFolder = folders.find(({ role }) => role === 'sent')?.path;
  if (!position || !located) return { sentFolder, original: undefined };
  const { found, structure } = located;
  const [header] = (await reader.headers([found.headers])) as [Header];
  const attachments = structure.attachments
    .map((attachment) => {
      const { contentId } = attachment;
      const isShown =
        contentId !== null && contentIds.includes(contentId) && CONTENT_ID.test(contentId);
      return { ...attachment, contentId: isShown ? contentId : null };
    })
    // An answer needs only the images in the text that it quotes.
    .filter(({ contentId }) => forwards !== undefined || contentId !== null);
  return { sentFolder, original: { position, header, structure, attachments } };
}

const load = (
  mail: Mail,
  mailbox: Mailbox,
  { position, structure, attachments }: Original,
): OutgoingAttachment[] =>
  attachments.map((attachment) => ({
    ...attachment,
    content: readAttachment(mail, mailbox, position, structure, attachment),
  }));

const loadFiles = (drive: Drive, token: string, files: File[]): OutgoingAttachment[] =>
  drive.read(token, files).map((content, index) => {
    const { name, contentType } = files[index] as File;
    return { name, type: plainType(contentType), contentId: null, content };
  });

/** In lower case, and only with the parameter that a reader needs for a text. */
function plainType(contentType: string): string {
  const type = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  const [, charset] = /;\s*charset="?([\w-]+)"?/i.exec(contentType) ?? [];
  return charset && type.startsWith('text/') ? `${type}; charset=${charset}` : type;
}

/** In Base64, with a line break after every 76 characters. */
function encodedSize(size: number): number {
  const characters = Math.ceil(size / 3) * 4;
  return characters + Math.floor(Math.max(characters - 1, 0) / 76) * 2;
}

const sum = (sizes: number[]) => sizes.reduce((total, size) => total + size, 0);

/** What keeps a conversation together (RFC 5322). The IDs come from strangers. */
function conversation(header: Header | undefined): {
  inReplyTo: string | undefined;
  references: string[];
} {
  const { messageId, references = [] } = header ?? {};
  if (!messageId || !isMessageId(messageId)) return { inReplyTo: undefined, references: [] };
  const earlier = references.filter((id) => isMessageId(id) && id !== messageId);
  return { inReplyTo: messageId, references: [...earlier, messageId] };
}

const toPerson = ({ name = '', address }: Recipient): Person => ({ name, address });

/** Each address once, however it is written. */
function distinct(recipients: Recipient[]): string[] {
  const byAddress = new Map<string, string>();
  for (const { address } of recipients) {
    const known = address.toLowerCase();
    if (!byAddress.has(known)) byAddress.set(known, address);
  }
  return [...byAddress.values()];
}

const isKey = ({ mailboxId, authorId, clientId }: Key) =>
  and(eq(sends.mailboxId, mailboxId), eq(sends.authorId, authorId), eq(sends.clientId, clientId));

const before = (ms: number) => sql`clock_timestamp() - ${`${ms} milliseconds`}::interval`;

const isOlder = (ms: number) => sql<boolean>`${sends.createdAt} < ${before(ms)}`;

async function findSend(db: Database, key: Key): Promise<Row | undefined> {
  const [row] = await db
    .select({
      ...getTableColumns(sends),
      isLost: isOlder(LOST_MS),
    })
    .from(sends)
    .where(isKey(key));
  if (!row) return undefined;
  const { isLost, ...send } = row;
  return send.state === 'sending' && isLost ? { ...send, state: 'unknown' } : send;
}

function toSend(row: Row, recipients: string[]): Send {
  const { mailboxId, clientId, messageId, state, savedToSent, rejected } = row;
  return {
    clientId,
    state,
    reference: encodeReference(mailboxId, messageId),
    savedToSent,
    // The request is the same one, so its recipients are, too.
    rejected: rejected.map((place) => ({ address: recipients[place] ?? '', reason: null })),
  };
}

/** The `clientId` of a message cannot be used again before. */
export async function deleteOldSends(db: Database): Promise<void> {
  await db.delete(sends).where(lt(sends.createdAt, before(KEPT_DAYS * 24 * 60 * 60 * 1000)));
}
