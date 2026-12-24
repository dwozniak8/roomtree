import {
  type Actor,
  accessibleRooms,
  authorize,
  CoreError,
  type CoreEvent,
  type Database,
  directRooms,
  getRoom,
  getUser,
  hasPgCode,
  type Page,
} from '@roomtree/core';
import { HttpError } from '@roomtree/service-kit';
import { and, asc, eq, gt, isNotNull, or, type SQL, sql } from 'drizzle-orm';
import { validate as isUuid, v7 as uuid } from 'uuid';
import type { Connected } from './connect.js';
import { mailboxes, now, sends } from './schema.js';
import type { Secrets } from './secrets.js';

export type Mailbox = typeof mailboxes.$inferSelect;
export type User = Extract<Actor, { kind: 'user' }>;

export interface Mail extends Connected {
  core: Database;
  db: Database;
}

const UNIQUE_VIOLATION = '23505';
const SERVER: Actor = { kind: 'server' };

export interface NewMailbox {
  spaceId: string;
  userId?: string | undefined;
  roomId?: string | undefined;
  address: string;
  password: string;
  username?: string | undefined;
  name?: string | undefined;
}

/** Saves a mailbox that exists on the mail server, after signing in to it. */
export async function createMailbox(mail: Mail, input: NewMailbox): Promise<Mailbox> {
  const { core, db, imap, secrets } = mail;
  const { spaceId, userId = null, roomId = null, address, password, name = null } = input;
  const username = input.username ?? address;
  await assertOwner(core, input);
  const hasAddress = eq(sql`lower(${mailboxes.address})`, address.toLowerCase());
  const [taken] = await db.select({ id: mailboxes.id }).from(mailboxes).where(hasAddress);
  if (taken) throw new HttpError('mailbox_address_taken');
  await imap.signIn(username, password);
  const id = uuid();
  const owner = { spaceId, userId, roomId };
  const row = { id, ...owner, address, name, username, password: secrets.encrypt(password, id) };
  const [created] = await db
    .insert(mailboxes)
    .values(row)
    .returning()
    .catch((error) => {
      throw hasPgCode(error, UNIQUE_VIOLATION) ? new HttpError('mailbox_address_taken') : error;
    });
  try {
    // The event of an owner who was deleted meanwhile may have been handled before the insert.
    await assertOwner(core, input);
  } catch (error) {
    await db.delete(mailboxes).where(eq(mailboxes.id, id));
    throw error;
  }
  return created as Mailbox;
}

async function assertOwner(core: Database, { spaceId, userId, roomId }: NewMailbox) {
  const space = await getRoom(core, SERVER, spaceId);
  if (space.type !== 'space') throw new CoreError('room_not_found');
  if (userId !== undefined) await getUser(core, userId);
  if (roomId === undefined) return;
  const room = await getRoom(core, SERVER, roomId);
  if (room.spaceId !== space.id) throw new CoreError('room_not_found');
}

export interface MailboxPatch {
  password?: string | undefined;
  username?: string | undefined;
  name?: string | null | undefined;
}

/** Signs in with a new password or username before it is saved. */
export async function updateMailbox(
  { db, imap, secrets }: Mail,
  id: string,
  { password, username, name }: MailboxPatch,
): Promise<Mailbox> {
  const mailbox = await findMailbox(db, id);
  if (!mailbox) throw new HttpError('mailbox_not_found');
  if (password !== undefined || username !== undefined) {
    const current = password ?? secrets.decrypt(mailbox.password, mailbox.id);
    if (current === null) {
      const cause = new Error(`No key can decrypt the password: mailbox ${mailbox.id}`);
      throw new HttpError('mailbox_unavailable', { cause });
    }
    await imap.signIn(username ?? mailbox.username, current);
  }
  const [updated] = await db
    .update(mailboxes)
    .set({
      username,
      name,
      password: password === undefined ? undefined : secrets.encrypt(password, mailbox.id),
      updatedAt: now,
    })
    .where(eq(mailboxes.id, mailbox.id))
    .returning();
  if (!updated) throw new HttpError('mailbox_not_found');
  return updated;
}

/** Removes a mailbox from Roomtree. Its mail stays on the mail server. */
export async function deleteMailbox({ db }: Mail, id: string): Promise<void> {
  const mailbox = await findMailbox(db, id);
  if (!mailbox) throw new HttpError('mailbox_not_found');
  await db.delete(mailboxes).where(eq(mailboxes.id, mailbox.id));
}

async function findMailbox(db: Database, id: string): Promise<Mailbox | undefined> {
  if (!isUuid(id)) return undefined;
  const [mailbox] = await db.select().from(mailboxes).where(eq(mailboxes.id, id));
  return mailbox;
}

export interface MailboxFilter {
  userId?: string | undefined;
  roomId?: string | undefined;
  limit: number;
  cursor?: string | undefined;
}

/** All mailboxes for the server key, and for a person those that they can open. */
export async function listMailboxes(
  mail: Mail,
  actor: Actor,
  { userId, roomId, limit, cursor }: MailboxFilter,
): Promise<Page<Mailbox>> {
  const rows = await mail.db
    .select()
    .from(mailboxes)
    .where(
      and(
        userId === undefined ? undefined : eq(mailboxes.userId, userId),
        roomId === undefined ? undefined : eq(mailboxes.roomId, roomId),
        cursor === undefined ? undefined : gt(mailboxes.id, cursor),
        actor.kind === 'user' ? await openTo(mail, actor) : undefined,
      ),
    )
    .orderBy(asc(mailboxes.id))
    .limit(limit + 1);
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}

/** The mailbox, if this person can open it. Call it for every request, before the mail server. */
export async function openMailbox(mail: Mail, actor: User, id: string): Promise<Mailbox> {
  const [mailbox] = await openMailboxes(mail, actor, [id]);
  if (!mailbox) throw new HttpError('mailbox_not_found');
  return mailbox;
}

/**
 * The same for a request that takes long. Only the start of a request finds out whether the person
 * is blocked.
 */
export async function reopenMailbox(mail: Mail, actor: User, id: string): Promise<Mailbox> {
  const { disabled } = await getUser(mail.core, actor.userId);
  if (disabled) throw new CoreError('user_disabled');
  return openMailbox(mail, actor, id);
}

/** The mailbox, if this person can send from it and organise it. Call it for every request. */
export async function openToChange(mail: Mail, actor: User, id: string): Promise<Mailbox> {
  const mailbox = await openMailbox(mail, actor, id);
  if (mailbox.roomId) await authorize(mail.core, actor, mailbox.roomId, 'member');
  return mailbox;
}

/** The same again in a request that takes long, see `reopenMailbox`. */
export async function reopenToChange(mail: Mail, actor: User, id: string): Promise<Mailbox> {
  await reopenMailbox(mail, actor, id);
  return openToChange(mail, actor, id);
}

/** Those of the mailboxes that this person can open. */
export async function openMailboxes(mail: Mail, actor: User, ids: string[]): Promise<Mailbox[]> {
  const valid = ids.filter((id) => isUuid(id));
  if (!valid.length) return [];
  return mail.db
    .select()
    .from(mailboxes)
    .where(and(sql`${mailboxes.id} = any(${sql.param(valid)}::uuid[])`, await openTo(mail, actor)));
}

/**
 * The only place that decides who can open a mailbox: the person it belongs to, while they are in
 * its space, or everyone who can read the room it belongs to.
 */
async function openTo({ core, db }: Mail, actor: User): Promise<SQL | undefined> {
  const inSpace = eq(mailboxes.spaceId, actor.spaceId);
  const [memberships, owners] = await Promise.all([
    directRooms(core, actor),
    db
      .selectDistinct({ roomId: mailboxes.roomId })
      .from(mailboxes)
      .where(and(inSpace, isNotNull(mailboxes.roomId))),
  ]);
  const rooms = await accessibleRooms(
    core,
    actor,
    owners.flatMap(({ roomId }) => roomId ?? []),
  );
  const isOwn = memberships.length ? eq(mailboxes.userId, actor.userId) : sql`false`;
  const isShared = sql`${mailboxes.roomId} = any(${sql.param(rooms)}::uuid[])`;
  return and(inSpace, or(isOwn, isShared));
}

/** Removes the mailboxes of a deleted person, room or space. Repeating it changes nothing. */
export async function handleCoreEvent(event: CoreEvent, db: Database): Promise<void> {
  const owner =
    event.type === 'user.deleted'
      ? eq(mailboxes.userId, event.payload.userId)
      : // The room is the space itself when that was deleted, with the mailboxes of its people.
        or(eq(mailboxes.roomId, event.payload.roomId), eq(mailboxes.spaceId, event.payload.roomId));
  await db.delete(mailboxes).where(owner);
  if (event.type === 'user.deleted') {
    // What they sent from the mailboxes of rooms.
    await db.delete(sends).where(eq(sends.authorId, event.payload.userId));
  }
}

/**
 * Encrypts every password with the first key, so that the others can be removed from the
 * configuration. Throws when no key fits some of them, which ends up in the log.
 */
export async function renewPasswords(db: Database, secrets: Secrets): Promise<void> {
  const rows = await db
    .select({ id: mailboxes.id, password: mailboxes.password })
    .from(mailboxes)
    .orderBy(asc(mailboxes.id));
  const unreadable: string[] = [];
  for (const { id, password } of rows) {
    if (secrets.isCurrent(password, id)) continue;
    const clear = secrets.decrypt(password, id);
    if (clear === null) {
      unreadable.push(id);
      continue;
    }
    await db
      .update(mailboxes)
      .set({ password: secrets.encrypt(clear, id) })
      // Unless somebody has changed it meanwhile.
      .where(and(eq(mailboxes.id, id), eq(mailboxes.password, password)));
  }
  if (!unreadable.length) return;
  const some = unreadable.slice(0, 20).join(', ');
  throw new Error(`No key can decrypt the passwords of ${unreadable.length} mailboxes: ${some}`);
}
