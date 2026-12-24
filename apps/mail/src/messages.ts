import { pipeline, type Readable, Readable as Stream } from 'node:stream';
import { HttpError } from '@roomtree/service-kit';
import type {
  FetchMessageObject,
  ImapFlow,
  ListOptions,
  ListResponse,
  SearchObject,
} from 'imapflow';
import libbase64 from 'libbase64';
import libqp from 'libqp';
import {
  decodePosition,
  decodeReference,
  encodePosition,
  encodeReference,
  type Position,
} from './ids.js';
import { isNoAccess, isRefusal, isRefusedCommand, isTooLarge } from './imap.js';
import type { Mail, Mailbox } from './mailboxes.js';
import type { Header, Person } from './parse.js';
import { HEADER_BYTES } from './reader.js';
import { type Attachment, assemble, describe, type Structure } from './structure.js';

/** Headers that are loaded together. */
const PAGE = 50;
/** How much of an attachment is in memory at once. */
const CHUNK_BYTES = 256 * 1024;
/** How often a running download checks whether the person can still open the mailbox. */
const CHECK_MS = 10_000;
/** The parser reads no more parts either. */
const MAX_ATTACHMENTS = 1_000;
/** Copies of one message that are compared, at most. */
const MAX_COPIES = 200;

const ROLES: Record<string, Role> = {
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
  /** Fields that have more than is returned here, or that may have more. */
  incomplete: Header['incomplete'];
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
    openFolders(client, { statusQuery: { messages: true, unseen: true } }),
  );
  return found.map(({ path, name, role, status }) => ({
    path,
    name,
    role,
    unread: status?.unseen ?? 0,
    total: status?.messages ?? 0,
  }));
}

type OpenFolder = ListResponse & { role: Role | null };

/** The folders that have messages. Everything that depends on a role asks here. */
export async function openFolders(client: ImapFlow, options?: ListOptions): Promise<OpenFolder[]> {
  const folders = await client.list(options);
  const byPath = new Map<string, Role>();
  for (const [flag, role] of Object.entries(ROLES)) {
    const folder = withRole(folders, flag);
    if (folder && !byPath.has(folder.path)) byPath.set(folder.path, role);
  }
  return folders
    .filter(({ flags }) => !flags.has('\\Noselect') && !flags.has('\\NonExistent'))
    .map((folder) => ({
      ...folder,
      role: folder.path.toUpperCase() === 'INBOX' ? 'inbox' : (byPath.get(folder.path) ?? null),
    }));
}

/**
 * The folder that the server marks, or else the one that the package guesses from its name. It
 * also guesses `Clients/Bin`, where deleting for good would lose the messages of a client, so a
 * guess counts only at the top or directly below the inbox.
 */
function withRole(folders: ListResponse[], flag: string): ListResponse | undefined {
  // Also when the server has not said that it marks folders. Then the package only guesses.
  const isMarked = ({ flags }: ListResponse) =>
    [...flags].some((one) => one.toLowerCase() === flag.toLowerCase());
  const marked = folders.filter(isMarked);
  if (marked.length) return marked.find(({ specialUse }) => specialUse === flag) ?? marked[0];
  return folders.find(
    ({ specialUse, parent }) =>
      specialUse === flag &&
      (!parent.length || (parent.length === 1 && parent[0]?.toUpperCase() === 'INBOX')),
  );
}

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
  const { place, uids, hasMore } = await mail.imap.use(mailbox, async (client) => {
    const opened = await openFolder(client, folder);
    const { exists, uidValidity } = opened;
    const place = { folder, uidValidity };
    const position = cursor === undefined ? undefined : decodePosition(cursor);
    if (cursor !== undefined && position?.uidValidity !== uidValidity) {
      const message = 'The folder has changed, so load it from the beginning';
      throw new HttpError('validation_failed', { errors: [{ field: 'cursor', message }] });
    }
    const isFiltered = Object.values(filter).some((value) => value !== undefined);
    if (!isFiltered && !position) {
      // Without a search, however many messages there are.
      const range = `${Math.max(exists - limit + 1, 1)}:${exists}`;
      const latest = exists ? await client.fetchAll(range, { uid: true }) : [];
      const uids = latest.map(({ uid }) => uid).sort((a, b) => b - a);
      return { place, uids, hasMore: exists > limit };
    }
    const uids = position?.uid === 1 ? [] : await search(client, toSearch(filter, position?.uid));
    const page = uids.sort((a, b) => b - a).slice(0, limit);
    return { place, uids: page, hasMore: uids.length > limit };
  });
  const items = await loadSummaries(mail, mailbox, place, uids, (error) => {
    throw isRefusedCommand(error) ? new HttpError('folder_not_found') : error;
  });
  const last = hasMore ? uids.at(-1) : undefined;
  return { items, nextCursor: last ? encodePosition({ ...place, uid: last }) : null };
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

export async function search(client: ImapFlow, query: SearchObject): Promise<number[]> {
  const uids = await client.search(query, { uid: true, strict: true });
  // Otherwise a server that cannot search would look like an empty folder.
  if (!uids) throw Object.assign(new Error(), { code: 'SearchRefused', responseStatus: 'NO' });
  return uids;
}

/** Opens a folder, by default so that nothing in it can change. */
export async function examine(client: ImapFlow, path: string, readOnly = true) {
  const { exists, uidValidity } = await client.mailboxOpen(path, { readOnly });
  return { exists, uidValidity: String(uidValidity) };
}

const openFolder = (client: ImapFlow, path: string, readOnly?: boolean) =>
  examine(client, path, readOnly).catch((error) => {
    throw isRefusedCommand(error) ? new HttpError('folder_not_found') : error;
  });

const HEADER = { key: 'HEADER', start: 0, maxLength: HEADER_BYTES };

/**
 * Without messages that are being deleted. Servers may still answer for them, with NIL instead of
 * the content, which must never look like an empty message. Others are only marked, by another
 * program or by `organise.ts`, until the server removes them.
 */
export async function fetchHeaders(client: ImapFlow, uids: number[]) {
  const query = { uid: true, flags: true, size: true, internalDate: true, bodyParts: [HEADER] };
  const found = await client.fetchAll(uids.join(','), query, { uid: true });
  return found.flatMap(({ headers, ...message }) =>
    headers && !message.flags?.has('\\Deleted') ? [{ ...message, headers }] : [],
  );
}

/**
 * Loads these messages, without those that are gone. `onError` decides about an error of the mail
 * server: it throws, or the messages are left out.
 */
export async function loadSummaries(
  { imap, reader }: Mail,
  mailbox: Mailbox,
  place: Omit<Position, 'uid'>,
  uids: number[],
  onError: (error: unknown) => undefined,
): Promise<Summary[]> {
  const items: Summary[] = [];
  // In parts, so that a long page takes turns with those of other people. A connection is only used
  // while a part is loaded, not while it waits.
  for (let start = 0; start < uids.length; start += PAGE) {
    const part = uids.slice(start, start + PAGE);
    const load = () =>
      imap.use(mailbox, async (client) => {
        try {
          const { uidValidity } = await examine(client, place.folder);
          return uidValidity === place.uidValidity ? await fetchHeaders(client, part) : [];
        } catch (error) {
          return onError(error) ?? [];
        }
      });
    const summaries = await reader.whenRoomForHeaders(mailbox.id, load, async (found) => {
      found.sort((a, b) => b.uid - a.uid);
      const headers = await reader.headers(found.map(({ headers }) => headers));
      return found.map((message, index) =>
        toSummary(mailbox, { ...place, uid: message.uid }, message, headers[index] as Header),
      );
    });
    items.push(...summaries);
  }
  return items;
}

function toSummary(
  mailbox: Mailbox,
  position: Position,
  { flags, size, internalDate }: FetchMessageObject,
  { subject, from, to, date, messageId, incomplete }: Header,
): Summary {
  return {
    id: encodePosition(position),
    mailboxId: mailbox.id,
    folder: position.folder,
    reference: encodeReference(mailbox.id, messageId),
    subject,
    from,
    to,
    date,
    receivedAt: toIso(internalDate),
    size: size ?? 0,
    read: flags?.has('\\Seen') ?? false,
    flagged: flags?.has('\\Flagged') ?? false,
    answered: flags?.has('\\Answered') ?? false,
    incomplete,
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
  const [header] = (await reader.headers([found.headers])) as [Header];
  return {
    ...toSummary(mailbox, position, found, header),
    cc: header.cc,
    bcc: header.bcc,
    replyTo: header.replyTo,
    ...content,
    attachments: structure.attachments,
  };
}

/** Opens the folder of a message, if its messages still have the same numbers. */
export async function openAt(
  client: ImapFlow,
  { folder, uidValidity }: Position,
  { readOnly } = { readOnly: true },
): Promise<void> {
  const opened = await openFolder(client, folder, readOnly).catch((error) => {
    throw error instanceof HttpError ? new HttpError('message_not_found') : error;
  });
  if (opened.uidValidity !== uidValidity) throw new HttpError('message_not_found');
}

export async function locate(
  client: ImapFlow,
  position: Position,
): Promise<{ found: FetchMessageObject & { headers: Buffer }; structure: Structure }> {
  await openAt(client, position);
  const [header] = await fetchHeaders(client, [position.uid]);
  if (!header) throw new HttpError('message_not_found');
  const found = await fetchOne(client, position, { bodyStructure: true }).catch((error) => {
    // Thousands of parts, or parts inside each other.
    throw isTooLarge(error) ? new HttpError('message_too_large') : error;
  });
  if (!found) throw new HttpError('message_not_found');
  // The package leaves out a structure that is nested too deeply.
  if (!found.bodyStructure) throw new HttpError('message_too_large');
  const structure = describe(found.bodyStructure);
  if (structure.attachments.length > MAX_ATTACHMENTS) throw new HttpError('message_too_large');
  return { found: header, structure };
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

/**
 * The content of an attachment. The first part of it is loaded before this returns. `reopen` checks
 * from time to time whether the person can still open the mailbox, and throws when they cannot.
 */
export async function getAttachment(
  mail: Mail,
  opened: Mailbox,
  id: string,
  partId: string,
  reopen: () => Promise<Mailbox>,
): Promise<{ attachment: Attachment; content: Readable }> {
  const position = decodePosition(id);
  if (!position) throw new HttpError('message_not_found');
  const { structure } = await mail.imap.use(opened, (client) => locate(client, position));
  const attachment = structure.attachments.find((candidate) => candidate.id === partId);
  if (!attachment) throw new HttpError('attachment_not_found');
  let mailbox = opened;
  let checkedAt = performance.now();
  const load = partLoader(mail, position, attachment, async () => {
    if (performance.now() - checkedAt >= CHECK_MS) {
      mailbox = await reopen();
      checkedAt = performance.now();
    }
    return mailbox;
  });
  const first = await load(0);
  return { attachment, content: stream(load, structure.encodings.get(partId), first) };
}

/** The content of an attachment, of which nothing is loaded before somebody reads it. */
export function readAttachment(
  mail: Mail,
  mailbox: Mailbox,
  position: Position,
  { encodings }: Structure,
  attachment: Attachment,
): Readable {
  const load = partLoader(mail, position, attachment, async () => mailbox);
  return stream(load, encodings.get(attachment.id));
}

type LoadPart = (start: number) => Promise<Buffer>;

function partLoader(
  { imap }: Mail,
  position: Position,
  { id, size }: Attachment,
  current: () => Promise<Mailbox>,
): LoadPart {
  return async (start) =>
    imap.use(await current(), async (client) => {
      await openAt(client, position);
      const part = { key: id, start, maxLength: CHUNK_BYTES };
      const found = await fetchOne(client, position, { bodyParts: [part] });
      const chunk = found?.bodyParts?.get(id);
      if (chunk) return chunk;
      // Some servers answer like this for an empty part. Otherwise the message was deleted, and
      // ending here would leave the reader with a part of the file that looks complete.
      if (found && size === 0) return Buffer.alloc(0);
      throw new HttpError('message_not_found');
    });
}

function stream(load: LoadPart, encoding: string | undefined, first?: Buffer): Readable {
  // The connection is free between the parts, so a slow download holds nothing up.
  async function* chunks() {
    for (let chunk = first ?? (await load(0)), start = 0; chunk.length; chunk = await load(start)) {
      yield chunk;
      start += chunk.length;
      if (chunk.length < CHUNK_BYTES || result.destroyed) return;
    }
  }
  const result = decode(chunks(), encoding);
  return result;
}

function decode(chunks: AsyncIterable<Buffer>, encoding = ''): Readable {
  const decoders = { base64: libbase64.Decoder, 'quoted-printable': libqp.Decoder };
  const Decoder = decoders[encoding as keyof typeof decoders];
  if (!Decoder) return Stream.from(chunks);
  // `pipeline` alone would load the first parts before anybody reads.
  async function* decoded() {
    const source = Stream.from(chunks);
    try {
      // An error reaches whoever reads the result.
      yield* pipeline(source, new (Decoder as typeof libqp.Decoder)(), () => {});
    } finally {
      // Whoever closes the result can rely on it that nothing is loading any more.
      if (!source.closed) await new Promise((resolve) => source.destroy().once('close', resolve));
    }
  }
  return Stream.from(decoded());
}

/**
 * Finds messages by reference in every folder of their mailboxes. `unavailable` has the references
 * whose mailbox or folder cannot be read at the moment; any other that is missing was deleted.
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
        return await findIn(mail, mailbox, messageIds);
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

async function findIn(
  mail: Mail,
  mailbox: Mailbox,
  messageIds: string[],
): Promise<{ items: Summary[]; unavailable: string[] }> {
  const best = new Map<string, Summary>();
  let isMissed = false;
  // Folders can be deleted meanwhile, and shared ones can be listed but closed.
  const skip = (error: unknown): undefined => {
    if (isNoAccess(error)) return;
    if (!isRefusal(error)) throw error;
    isMissed = true;
  };
  const places = await mail.imap.use(mailbox, async (client) => {
    const places: { folder: string; uidValidity: string; uids: number[] }[] = [];
    for (const { path: folder } of await openFolders(client)) {
      try {
        const { exists, uidValidity } = await examine(client, folder);
        const uids = exists ? await searchIds(client, messageIds) : [];
        places.push({ folder, uidValidity, uids: uids.sort((a, b) => b - a) });
      } catch (error) {
        skip(error);
      }
    }
    return places;
  });
  for (const { uids, ...place } of places) {
    const found = await loadSummaries(mail, mailbox, place, uids, skip);
    // The first to arrive comes first, because the time alone can be the same.
    for (const message of found.reverse()) {
      const known = message.reference && best.get(message.reference);
      // Anyone can send a message with the ID of another one. The original arrived first.
      if (message.reference && (!known || arrival(message) < arrival(known))) {
        best.set(message.reference, message);
      }
    }
  }
  const items: Summary[] = [];
  const unavailable: string[] = [];
  for (const messageId of messageIds) {
    const reference = encodeReference(mailbox.id, messageId) ?? '';
    const message = best.get(reference);
    if (message) items.push(message);
    else if (isMissed) unavailable.push(reference);
  }
  return { items, unavailable };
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
