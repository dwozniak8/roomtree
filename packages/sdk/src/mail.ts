import type { Client } from 'openapi-fetch';
import { createTypedClient, type RoomtreeOptions } from './client.js';
import type { MailMessage, paths } from './mail-schema.js';

export type { RoomtreeOptions } from './client.js';
export type {
  Mailbox,
  MailFolder,
  MailMessage,
  MailMessageSummary,
  Member,
  Problem,
  paths,
  Room,
  User,
} from './mail-schema.js';

export interface Mail extends Client<paths> {
  /**
   * Returns the `html` of a message with the images that came with it, as `data:` URLs. They also
   * appear in a sandboxed iframe, which cannot load them itself. An image that is larger than 5 MB,
   * of an unusual type or not available stays as it is. It does not throw.
   */
  loadImages(message: MailMessage): Promise<string | null>;
}

/** Creates a client for `mail`. It behaves like the one of `createRoomtree`. */
export function createMail(options: RoomtreeOptions): Mail {
  const client = createTypedClient<paths>(options);
  return Object.assign(client, {
    loadImages: (message: MailMessage) => loadImages(client, message),
  });
}

/** Mail has cleaned the HTML, so every image is written like this, and text has no `<`. */
const IMAGE = /(<img [^<>]*?\bsrc=")cid:([^"<>]*)"/g;
/** These cannot contain scripts or links. */
const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const MAX_BYTES = 5_000_000;

async function loadImages(client: Client<paths>, message: MailMessage): Promise<string | null> {
  const { id: messageId, mailboxId: id, html, attachments } = message;
  if (html === null) return null;
  const used = new Set([...html.matchAll(IMAGE)].map(([, , contentId = '']) => decode(contentId)));
  const images = new Map<string, string>();
  for (const { id: partId, contentId, type, size } of attachments) {
    if (contentId === null || !used.has(contentId) || images.has(contentId)) continue;
    if (!TYPES.includes(type) || size > MAX_BYTES) continue;
    const loading = client.GET('/v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}', {
      params: { path: { id, messageId, partId } },
      parseAs: 'arrayBuffer',
    });
    const { data } = await loading.catch(() => ({ data: undefined }));
    if (data) images.set(contentId, `data:${type};base64,${toBase64(data as ArrayBuffer)}`);
  }
  return html.replace(IMAGE, (image, start: string, contentId: string) => {
    const url = images.get(decode(contentId));
    return url ? `${start}${url}"` : image;
  });
}

function decode(contentId: string): string {
  const text = contentId.replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

function toBase64(content: ArrayBuffer): string {
  const bytes = new Uint8Array(content);
  let text = '';
  for (let start = 0; start < bytes.length; start += 8_192) {
    text += String.fromCharCode(...bytes.subarray(start, start + 8_192));
  }
  return btoa(text);
}
