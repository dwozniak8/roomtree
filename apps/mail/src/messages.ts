import { pipeline, type Readable, Readable as Stream } from 'node:stream';
import { HttpError } from '@roomtree/service-kit';
import type { FetchMessageObject, ImapFlow, ListResponse, SearchObject } from 'imapflow';
import libbase64 from 'libbase64';
import libqp from 'libqp';
import {
  decodePosition,
  decodeReference,
  encodePosition,
  encodeReference,
  type Position,
} from './ids.js';
import { isRefusedCommand, isTooLarge } from './imap.js';
import type { Mail, Mailbox } from './mailboxes.js';
import type { Header, Person } from './parse.js';
import { type Attachment, assemble, describe, type Structure } from './structure.js';

/** What is read of a header. Ordinary ones have a few kilobytes. */
const HEADER_BYTES = 64 * 1024;
/** How much of an attachment is in memory at once. */
const CHUNK_BYTES = 256 * 1024;
/** Copies of one message that are compared, at most. */
const MAX_COPIES = 200;

const ROLES: Record<string, Role> = {
  '\\Inbox': 'inbox',
  '\\Sent': 'sent',
  '\\Trash': 'trash',
  '\\Junk': 'junk',
  '\\Archive': 'archive',
};
type Role = 'inbox' | 'sent' | 'trash' | 'junk' | 'archive';

export interface Folder {
  path: string;
  name: string;
  role: Role | null;
  unread: number;
  total: number;
}

export interface Summary {
  id: string;
  mailboxId: string;
  folder: string;
  reference: string | null;
  subject: string;
  from: Person[];
  to: Person[];
  date: string | null;
  receivedAt: string | null;
  size: number;
  read: boolean;
  flagged: boolean;
  answered: boolean;
}

export interface Message extends Summary {
  cc: Person[];
  bcc: Person[];
  replyTo: Person[];
  text: string | null;
  html: string | null;
  hasRemoteImages: boolean;
  attachments: Attachment[];
}

export async function listFolders({ imap }: Mail, mailbox: Mailbox): Promise<Folder[]> {
  const found = await imap.use(mailbox, (client) =>
    client.list({ statusQuery: { messages: true, unseen: true } }),
  );
  return found.filter(canOpen).map(({ path, name, specialUse = '', status }) => ({
    path,
    name,
    role: ROLES[specialUse] ?? null,
    unread: status?.unseen ?? 0,
    total: status?.messages ?? 0,
  }));
}

/** Some folders exist only to contain others. */
const canOpen = ({ flags }: ListResponse) =>
  !flags.has('\\Noselect') && !flags.has('\\NonExistent');

export interface MessageFilter {
  folder: string;
  q?: string | undefined;
  from?: string | undefined;
  since?: string | undefined;
  before?: string | undefined;
  unread?: boolean | undefined;
  limit: number;
  cursor?: string | undefined;
}

/** A page of a folder, with the message that arrived last at the beginning. */
export async function listMessages(
  mail: Mail,
  mailbox: Mailbox,
  { folder, limit, cursor, ...filter }: MessageFilter,
): Promise<{ items: Summary[]; nextCursor: string | null }> {
  const { uidValidity, found, last } = await mail.imap.use(mailbox, async (client) => {
    const opened = await openFolder(client, folder);
    const { exists, uidValidity } = opened;
    const position = cursor === undefined ? undefined : decodePosition(cursor);
    if (cursor !== undefined && position?.uidValidity !== uidValidity) {
      const message = 'The folder has changed, so load it from the beginning';
      throw new HttpError('validation_failed', { errors: [{ field: 'cursor', message }] });
    }
    const isFiltered = Object.values(filter).some((value) => value !== undefined);
    if (!isFiltered && !position) {
      // Without a search, however many messages there are.
      const first = Math.max(exists - limit + 1, 1);
      const found = exists ? await fetchHeaders(client, `${first}:*`, false) : [];
      found.sort((a, b) => b.uid - a.uid);
      return { uidValidity, found, last: exists > limit ? found.at(-1)?.uid : undefined };
    }
    const uids = position?.uid === 1 ? [] : await search(client, toSearch(filter, position?.uid));
    const page = uids.sort((a, b) => b - a).slice(0, limit);
    const found = page.length ? await fetchHeaders(client, page.join(','), true) : [];
    found.sort((a, b) => b.uid - a.uid);
    return { uidValidity, found, last: uids.length > limit ? page.at(-1) : undefined };
  });
  const items = await summarize(mail, mailbox, folder, uidValidity, found);
  const nextCursor = last ? encodePosition({ folder, uidValidity, uid: last }) : null;
  return { items, nextCursor };
}

function toSearch(
  { q, from, since, before, unread }: Omit<MessageFilter, 'folder' | 'limit' | 'cursor'>,
  beforeUid: number | undefined,
): SearchObject {
  // The package decides how each value is written, so none of them can become a command.
  return {
    ...(q !== undefined && { text: q }),
    ...(from !== undefined && { from }),
    ...(since !== undefined && { since: new Date(since) }),
    ...(before !== undefined && { before: new Date(before) }),
    ...(unread !== undefined && { seen: !unread }),
    ...(beforeUid !== undefined && { uid: `1:${beforeUid - 1}` }),
  };
}

async function search(client: ImapFlow, query: SearchObject): Promise<number[]> {
  const uids = await client.search(query, { uid: true, strict: true });
  // Otherwise a server that cannot search would look like an empty folder.
  if (!uids) throw Object.assign(new Error(), { code: 'SearchRefused' });
  return uids;
}

/** Opens a folder without marking anything as read. */
async function openFolder(client: ImapFlow, path: string) {
  try {
    const { exists, uidValidity } = await client.mailboxOpen(path, { readOnly: true });
    return { exists, uidValidity: String(uidValidity) };
  } catch (error) {
    throw isRefusedCommand(error) ? new HttpError('folder_not_found') : error;
  }
}

const HEADER = { key: 'HEADER', start: 0, maxLength: HEADER_BYTES };

/**
 * Without messages that are being deleted. Servers may still answer for them, with NIL instead of
 * the content, which must never look like an empty message.
 */
async function fetchHeaders(client: ImapFlow, range: string, uid: boolean) {
  const query = { uid: true, flags: true, size: true, internalDate: true, bodyParts: [HEADER] };
  return (await client.fetchAll(range, query, { uid })).filter(({ headers }) => headers);
}

async function summarize(
  { reader }: Mail,
  mailbox: Mailbox,
  folder: string,
  uidValidity: string,
  found: FetchMessageObject[],
): Promise<Summary[]> {
  if (!found.length) return [];
  const headers = await reader.headers(found.map(({ headers }) => headers ?? Buffer.alloc(0)));
  return found.map((message, index) =>
    toSummary(mailbox, { folder, uidValidity, uid: message.uid }, message, headers[index]),
  );
}

function toSummary(
  mailbox: Mailbox,
  position: Position,
  { flags, size, internalDate }: FetchMessageObject,
  header: Header | null | undefined,
): Summary {
  return {
    id: encodePosition(position),
    mailboxId: mailbox.id,
    folder: position.folder,
    reference: encodeReference(mailbox.id, header?.messageId ?? null),
    subject: header?.subject ?? '',
    from: header?.from ?? [],
    to: header?.to ?? [],
    date: header?.date ?? null,
    receivedAt: toIso(internalDate),
    size: size ?? 0,
    read: flags?.has('\\Seen') ?? false,
    flagged: flags?.has('\\Flagged') ?? false,
    answered: flags?.has('\\Answered') ?? false,
  };
}

/** Null for a date that the server should not have sent. */
function toIso(date: Date | string | undefined): string | null {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) return null;
  const text = date.toISOString();
  return /^\d{4}-/.test(text) ? text : null;
}

/** Everything about a message except the content of its attachments. */
export async function getMessage(
  mail: Mail,
  mailbox: Mailbox,
  id: string,
  remoteImages: boolean,
): Promise<Message> {
  const { imap, reader, maxMessageBytes } = mail;
  const position = decodePosition(id);
  if (!position) throw new HttpError('message_not_found');
  const { found, structure } = await imap.use(mailbox, (client) => locate(client, position));
  const size = structure.texts.reduce((total, text) => total + text.size, 0);
  if (size > maxMessageBytes) {
    throw new HttpError('message_too_large', {
      errors: [{ field: 'text', message: `At most ${maxMessageBytes} bytes` }],
    });
  }
  const content = await reader.whenRoom(size, async () => {
    const texts = await imap.use(mailbox, (client) => loadTexts(client, position, structure, size));
    return reader.content(assemble(structure, texts), remoteImages);
  });
  const [header] = await reader.headers([found.headers ?? Buffer.alloc(0)]);
  return {
    ...toSummary(mailbox, position, found, header),
    cc: header?.cc ?? [],
    bcc: header?.bcc ?? [],
    replyTo: header?.replyTo ?? [],
    ...content,
    attachments: structure.attachments,
  };
}

/** Opens the folder of a message, if its messages still have the same numbers. */
async function openAt(client: ImapFlow, { folder, uidValidity }: Position): Promise<void> {
  const opened = await openFolder(client, folder).catch((error) => {
    throw error instanceof HttpError ? new HttpError('message_not_found') : error;
  });
  if (opened.uidValidity !== uidValidity) throw new HttpError('message_not_found');
}

async function locate(
  client: ImapFlow,
  position: Position,
): Promise<{ found: FetchMessageObject; structure: Structure }> {
  await openAt(client, position);
  const [header] = await fetchHeaders(client, String(position.uid), true);
  if (!header) throw new HttpError('message_not_found');
  const found = await fetchOne(client, position, { bodyStructure: true }).catch((error) => {
    // Thousands of parts, or parts inside each other.
    throw isTooLarge(error) ? new HttpError('message_too_large') : error;
  });
  if (!found) throw new HttpError('message_not_found');
  // The package leaves out a structure that is nested too deeply.
  if (!found.bodyStructure) throw new HttpError('message_too_large');
  return { found: header, structure: describe(found.bodyStructure) };
}

async function fetchOne(
  client: ImapFlow,
  { uid }: Position,
  query: Parameters<ImapFlow['fetchOne']>[1],
): Promise<FetchMessageObject | undefined> {
  return (await client.fetchOne(String(uid), { uid: true, ...query }, { uid: true })) || undefined;
}

async function loadTexts(
  client: ImapFlow,
  position: Position,
  { texts }: Structure,
  size: number,
): Promise<Map<string, Buffer>> {
  if (!texts.length) return new Map();
  await openAt(client, position);
  // Never more than the server has announced.
  const bodyParts = texts.map(({ part }) => ({ key: part, start: 0, maxLength: size || 1 }));
  const found = await fetchOne(client, position, { bodyParts });
  const contents = found?.bodyParts ?? new Map<string, Buffer>();
  // It was deleted while it was being read.
  const isGone = !found || texts.some(({ part, size }) => size > 0 && !contents.get(part));
  if (isGone) throw new HttpError('message_not_found');
  return contents;
}

/** The content of an attachment. The first part of it is loaded before this returns. */
export async function getAttachment(
  { imap }: Mail,
  mailbox: Mailbox,
  id: string,
  partId: string,
): Promise<{ attachment: Attachment; content: Readable }> {
  const position = decodePosition(id);
  if (!position) throw new HttpError('message_not_found');
  const { structure } = await imap.use(mailbox, (client) => locate(client, position));
  const attachment = structure.attachments.find((candidate) => candidate.id === partId);
  if (!attachment) throw new HttpError('attachment_not_found');

  const load = (start: number) =>
    imap.use(mailbox, async (client) => {
      await openAt(client, position);
      const part = { key: attachment.id, start, maxLength: CHUNK_BYTES };
      const found = await fetchOne(client, position, { bodyParts: [part] });
      const chunk = found?.bodyParts?.get(attachment.id);
      if (chunk) return chunk;
      // Some servers answer like this for an empty part. Otherwise the message was deleted, and
      // ending here would leave the reader with a part of the file that looks complete.
      if (found && attachment.size === 0) return Buffer.alloc(0);
      throw new HttpError('message_not_found');
    });
  const first = await load(0);
  // The connection is free between the parts, so a slow download holds nothing up.
  async function* chunks() {
    for (let chunk = first, start = 0; chunk.length; chunk = await load(start)) {
      yield chunk;
      start += chunk.length;
      if (chunk.length < CHUNK_BYTES) return;
    }
  }
  return { attachment, content: decode(chunks(), structure.encodings.get(partId)) };
}

function decode(chunks: AsyncIterable<Buffer>, encoding = ''): Readable {
  const source = Stream.from(chunks);
  const decoders = { base64: libbase64.Decoder, 'quoted-printable': libqp.Decoder };
  const Decoder = decoders[encoding as keyof typeof decoders];
  // An error reaches whoever reads the result.
  return Decoder ? pipeline(source, new Decoder(), () => {}) : source;
}

/**
 * Finds messages by reference in every folder of their mailboxes. `unavailable` has the references
 * whose mailbox cannot be read at the moment; any other that is missing was deleted.
 */
export async function findMessages(
  mail: Mail,
  open: (ids: string[]) => Promise<Mailbox[]>,
  references: string[],
): Promise<{ items: Summary[]; unavailable: string[] }> {
  const wanted = new Map<string, Set<string>>();
  for (const reference of new Set(references)) {
    const decoded = decodeReference(reference);
    if (!decoded) continue;
    const ids = wanted.get(decoded.mailboxId) ?? new Set();
    wanted.set(decoded.mailboxId, ids.add(decoded.messageId));
  }
  const results = await Promise.all(
    (await open([...wanted.keys()])).map(async (mailbox) => {
      const messageIds = [...(wanted.get(mailbox.id) ?? [])];
      try {
        return { items: await findIn(mail, mailbox, messageIds), unavailable: [] };
      } catch (error) {
        const isDown =
          error instanceof HttpError &&
          ['mail_server_unavailable', 'mailbox_unavailable'].includes(error.code);
        if (!isDown) throw error;
        const missed = messageIds.map((messageId) => encodeReference(mailbox.id, messageId) ?? '');
        return { items: [], unavailable: missed };
      }
    }),
  );
  return {
    items: results.flatMap(({ items }) => items),
    unavailable: results.flatMap(({ unavailable }) => unavailable),
  };
}

async function findIn(mail: Mail, mailbox: Mailbox, messageIds: string[]): Promise<Summary[]> {
  const best = new Map<string, Summary>();
  await mail.imap.use(mailbox, async (client) => {
    for (const { path } of (await client.list()).filter(canOpen)) {
      const { exists, uidValidity } = await openFolder(client, path);
      if (!exists) continue;
      const uids = await searchIds(client, messageIds);
      if (!uids.length) continue;
      const found = await fetchHeaders(client, uids.join(','), true);
      for (const message of await summarize(mail, mailbox, path, uidValidity, found)) {
        const known = message.reference && best.get(message.reference);
        // Anyone can send a message with the ID of another one. The original arrived first.
        if (message.reference && (!known || arrival(message) < arrival(known))) {
          best.set(message.reference, message);
        }
      }
    }
  });
  const references = messageIds.map((messageId) => encodeReference(mailbox.id, messageId));
  return references.flatMap((reference) => best.get(reference ?? '') ?? []);
}

const arrival = ({ receivedAt }: Summary) => receivedAt ?? '9999';

async function searchIds(client: ImapFlow, messageIds: string[]): Promise<number[]> {
  const query = (messageId: string): SearchObject => ({ header: { 'message-id': messageId } });
  const uids = await search(client, { or: messageIds.map(query) });
  if (uids.length <= MAX_COPIES) return uids;
  // So many copies of one message must not hide the others.
  const first: number[] = [];
  for (const messageId of messageIds) {
    const copies = (await search(client, query(messageId))).sort((a, b) => a - b);
    first.push(...copies.slice(0, Math.ceil(MAX_COPIES / messageIds.length)));
  }
  return first;
}
