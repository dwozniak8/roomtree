import { HttpError } from '@roomtree/service-kit';
import type { ImapFlow } from 'imapflow';
import { decodePosition, type Position } from './ids.js';
import { isUsable } from './imap.js';
import type { Mail, Mailbox } from './mailboxes.js';
import {
  examine,
  fetchHeaders,
  loadSummaries,
  openAt,
  openFolders,
  type Summary,
  search,
} from './messages.js';

/** New messages of a folder among which a moved one is looked for. */
const MAX_NEW = 100;
const BY_UID = { uid: true };

export interface MessagePatch {
  read?: boolean | undefined;
  flagged?: boolean | undefined;
  folder?: string | undefined;
}

/**
 * Marks and moves a message. Returns it as it is now, or null when the server has moved it but
 * does not say where it is.
 */
export async function updateMessage(
  mail: Mail,
  mailbox: Mailbox,
  id: string,
  { read, flagged, folder }: MessagePatch,
): Promise<Summary | null> {
  const now = await change(mail, mailbox, id, async (client, position) => {
    // Before anything is changed.
    const folders = folder === undefined ? [] : await openFolders(client);
    if (folder !== undefined && !folders.some(({ path }) => path === folder)) {
      throw new HttpError('folder_not_found');
    }
    const flags = { '\\Seen': read, '\\Flagged': flagged };
    for (const [flag, isSet] of Object.entries(flags)) {
      if (isSet === undefined) continue;
      const range = String(position.uid);
      await assertDone(
        client,
        isSet
          ? client.messageFlagsAdd(range, [flag], BY_UID)
          : client.messageFlagsRemove(range, [flag], BY_UID),
      );
    }
    if (folder === undefined || folder === position.folder) return position;
    return move(client, position, folder);
  });
  if (!now) return null;
  const { uid, ...place } = now;
  const [message] = await loadSummaries(mail, mailbox, place, [uid], (error) => {
    throw error;
  });
  // After a move, nobody knows whether it is gone or only somewhere else.
  if (!message && place.folder === decodePosition(id)?.folder) {
    throw new HttpError('message_not_found');
  }
  return message ?? null;
}

/** Moves a message to the trash. One that is in that folder already is deleted for good. */
export async function removeMessage(mail: Mail, mailbox: Mailbox, id: string): Promise<void> {
  await change(mail, mailbox, id, async (client, position) => {
    const trash = (await openFolders(client)).find(({ role }) => role === 'trash');
    if (!trash) {
      const message = 'The mailbox has no folder with the role trash';
      throw new HttpError('folder_not_found', { errors: [{ field: 'folder', message }] });
    }
    // Not from a folder below it: a frontend compares the folder with the role to ask first.
    if (position.folder === trash.path) await expunge(client, position);
    else await move(client, position, trash.path);
  });
}

async function change<T>(
  { imap }: Mail,
  mailbox: Mailbox,
  id: string,
  work: (client: ImapFlow, position: Position) => Promise<T>,
): Promise<T> {
  const position = decodePosition(id);
  if (!position) throw new HttpError('message_not_found');
  return imap.use(mailbox, async (client) => {
    await openAt(client, position, { readOnly: false });
    // Servers do not complain about changes to a message that is not there.
    const [message] = await fetchHeaders(client, [position.uid]);
    if (!message) throw new HttpError('message_not_found');
    return work(client, position);
  });
}

/** The package returns false both for a refusal and for a lost connection. */
async function assertDone<T>(
  client: ImapFlow,
  command: Promise<T | false | undefined>,
): Promise<T> {
  const result = await command;
  if (result) return result;
  throw isUsable(client) ? new HttpError('change_refused') : new Error();
}

/**
 * Moves a message. The package would do it with EXPUNGE on an old server, which also removes
 * whatever other programs have marked, so here such a message is only marked, too.
 */
async function move(
  client: ImapFlow,
  position: Position,
  folder: string,
): Promise<Position | null> {
  const [original] = await fetchHeaders(client, [position.uid]);
  if (!original) throw new HttpError('message_not_found');
  const status = await client.status(folder, { uidNext: true });
  const range = String(position.uid);
  const canMove = client.capabilities.has('MOVE');
  const moved = await assertDone(
    client,
    canMove ? client.messageMove(range, folder, BY_UID) : client.messageCopy(range, folder, BY_UID),
  );
  // Only now, so that a server which is lost in between leaves two of them and never none.
  if (!canMove) await expunge(client, position);
  const uid = moved.uidMap?.get(position.uid);
  if (uid && moved.uidValidity) return { folder, uidValidity: String(moved.uidValidity), uid };

  // The server does not say where it is, so it is among those that are new there.
  const { uidValidity } = await examine(client, folder);
  const first = (status ? status.uidNext : undefined) ?? 1;
  const uids = (await search(client, { uid: `${first}:*` })).filter((uid) => uid >= first);
  const candidates = await fetchHeaders(client, uids.sort((a, b) => b - a).slice(0, MAX_NEW));
  const copy = candidates.find(
    ({ size, headers }) => size === original.size && headers.equals(original.headers),
  );
  return copy ? { folder, uidValidity, uid: copy.uid } : null;
}

/** Deletes one message for good, or marks it for that on a server that cannot delete only one. */
async function expunge(client: ImapFlow, { uid }: Position): Promise<void> {
  const range = String(uid);
  if (!client.capabilities.has('UIDPLUS')) {
    await assertDone(client, client.messageFlagsAdd(range, ['\\Deleted'], BY_UID));
    return;
  }
  const isDeleted = await client.messageDelete(range, BY_UID);
  if (isDeleted) return;
  // Otherwise it would be gone from every list, although the request has failed.
  if (isUsable(client)) await client.messageFlagsRemove(range, ['\\Deleted'], BY_UID);
  await assertDone(client, Promise.resolve(isDeleted));
}
