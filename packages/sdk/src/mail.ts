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
   * appear in a sandboxed iframe, which cannot load them itself. It loads at most 50 images of up to
   * 5 MB each, and adds at most 25 MB in total. The others, and those of an unusual type or not
   * available, stay as they are. It does not throw.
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
const MAX_TOTAL_BYTES = 25_000_000;
const MAX_IMAGES = 50;
const LOADING_AT_ONCE = 4;

async function loadImages(client: Client<paths>, message: MailMessage): Promise<string | null> {
  const { id: messageId, mailboxId: id, html, attachments } = message;
  if (html === null) return null;
  const uses = new Map<string, number>();
  for (const [, , text = ''] of html.matchAll(IMAGE)) {
    const contentId = decode(text);
    uses.set(contentId, (uses.get(contentId) ?? 0) + 1);
  }
  const wanted = new Map<string, MailMessage['attachments'][number]>();
  let total = 0;
  for (const attachment of attachments) {
    const { contentId, type, size } = attachment;
    if (wanted.size === MAX_IMAGES) break;
    if (contentId === null || wanted.has(contentId)) continue;
    // The page has a copy of the image wherever it appears.
    const bytes = size * (uses.get(contentId) ?? 0);
    if (!uses.has(contentId) || !TYPES.includes(type) || size > MAX_BYTES) continue;
    if (total + bytes > MAX_TOTAL_BYTES) continue;
    total += bytes;
    wanted.set(contentId, attachment);
  }
  const images = new Map<string, string>();
  const waiting = wanted.entries();
  const loadNext = async () => {
    for (const [contentId, { id: partId, type }] of waiting) {
      const loading = client.GET('/v1/mailboxes/{id}/messages/{messageId}/attachments/{partId}', {
        params: { path: { id, messageId, partId } },
        parseAs: 'arrayBuffer',
      });
      const { data } = await loading.catch(() => ({ data: undefined }));
      if (data) images.set(contentId, `data:${type};base64,${toBase64(data as ArrayBuffer)}`);
    }
  };
  await Promise.all(Array.from({ length: LOADING_AT_ONCE }, loadNext));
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
