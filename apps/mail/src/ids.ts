import { parse, stringify } from 'uuid';

/** Where a message is now. */
export interface Position {
  folder: string;
  /** Changes when the server numbers the messages of a folder anew. */
  uidValidity: string;
  uid: number;
}

export function encodePosition({ folder, uidValidity, uid }: Position): string {
  return Buffer.from(`${uidValidity}.${uid}.${folder}`).toString('base64url');
}

/** What a server can number (RFC 3501). It would answer anything else with an error. */
const MAX_UID = 4_294_967_295;

/** Null for anything that `encodePosition` does not return for a message. */
export function decodePosition(id: string): Position | null {
  const text = Buffer.from(id, 'base64url').toString();
  const [, uidValidity, number, folder] =
    /^(\d{1,20})\.([1-9]\d{0,9})\.(\P{Cc}+)$/u.exec(text) ?? [];
  const uid = Number(number);
  return uidValidity && folder && uid <= MAX_UID ? { folder, uidValidity, uid } : null;
}

/** What a reference can have in the `attachments` of other services. */
const MAX_REFERENCE = 255;
const MAILBOX_BYTES = 16;
// With its brackets, one ID is never a part of another when the server searches for it.
const MESSAGE_ID = /^<[!-;=?-~]+@[!-;=?-~]+>$/;

/** Whether a `Message-ID` from a stranger can be used in a header, a search or a reference. */
export const isMessageId = (text: string) => MESSAGE_ID.test(text);

export interface Reference {
  mailboxId: string;
  /** The `Message-ID` header. */
  messageId: string;
}

/** Null when the message has no usable `Message-ID`, or one that is too long. */
export function encodeReference(mailboxId: string, messageId: string | null): string | null {
  if (!messageId || !isMessageId(messageId)) return null;
  const bytes = Buffer.concat([parse(mailboxId), Buffer.from(messageId)]);
  const reference = bytes.toString('base64url');
  return reference.length <= MAX_REFERENCE ? reference : null;
}

/** Null for anything that `encodeReference` does not return. */
export function decodeReference(reference: string): Reference | null {
  const bytes = Buffer.from(reference, 'base64url');
  const messageId = bytes.subarray(MAILBOX_BYTES).toString('latin1');
  if (!isMessageId(messageId)) return null;
  try {
    return { mailboxId: stringify(bytes.subarray(0, MAILBOX_BYTES)), messageId };
  } catch {
    return null;
  }
}
