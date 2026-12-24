import { randomUUID } from 'node:crypto';
import type { MessageStructureObject } from 'imapflow';

export interface Attachment {
  /** The number of the part in the message. */
  id: string;
  name: string;
  type: string;
  size: number;
  contentId: string | null;
}

/** A part of the message that is displayed as its text. */
export interface TextPart {
  part: string;
  type: string;
  parameters: Record<string, string>;
  encoding: string;
  size: number;
}

interface Group {
  type: string;
  parts: (Group | TextPart)[];
}

export interface Structure {
  text: Group;
  texts: TextPart[];
  attachments: Attachment[];
  encodings: Map<string, string>;
}

/** A message is made of a few. The rest of a crafted one is listed as attachments. */
const MAX_TEXTS = 50;
/** Longer names are cut. A longer `Content-ID` is left out, because nothing would match it. */
const MAX_NAME = 255;
const TOKEN = /^[\w!#$&^.+-]{1,100}$/;

/** Divides the parts of a message into its text and its attachments. */
export function describe(root: MessageStructureObject): Structure {
  const texts: TextPart[] = [];
  const attachments: Attachment[] = [];
  const encodings = new Map<string, string>();

  const visit = (node: MessageStructureObject, group: Group): void => {
    const type = node.type.toLowerCase();
    if (node.childNodes && type.startsWith('multipart/')) {
      const child: Group = { type, parts: [] };
      group.parts.push(child);
      for (const part of node.childNodes) visit(part, child);
      return;
    }
    const { part = '1', size = 0, parameters = {}, disposition, dispositionParameters } = node;
    const encoding = node.encoding?.toLowerCase() ?? '';
    const name = dispositionParameters?.filename ?? parameters.name;
    const isText = type === 'text/plain' || type === 'text/html';
    if (isText && !name && disposition !== 'attachment' && texts.length < MAX_TEXTS) {
      const text = { part, type, parameters, encoding, size };
      texts.push(text);
      group.parts.push(text);
      return;
    }
    encodings.set(part, encoding);
    const contentId = node.id?.trim().replace(/^<(.*)>$/, '$1') || null;
    attachments.push({
      id: part,
      name: cleanName(name) || (type === 'message/rfc822' ? 'message.eml' : 'attachment'),
      type:
        type.split('/').length === 2 && type.split('/').every((half) => TOKEN.test(half))
          ? type
          : 'application/octet-stream',
      // Base64 has lines of 76 characters and a line break for 57 bytes.
      size: encoding === 'base64' ? Math.floor((size * 57) / 78) : size,
      contentId: contentId && contentId.length > MAX_NAME ? null : contentId,
    });
  };

  const text: Group = { type: 'multipart/mixed', parts: [] };
  visit(root, text);
  return { text, texts, attachments, encodings };
}

/** Without characters that lead to another folder, or that hide the real ending of the name. */
function cleanName(name = ''): string {
  const visible = name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, '').replace(/[/\\]/g, '_');
  const short = visible.toWellFormed().trim().slice(0, MAX_NAME);
  return /^\.*$/.test(short) ? '' : short;
}

/**
 * A message with only the text, for the parser. It knows how the parts belong together, and the
 * attachments do not have to be loaded for that.
 */
export function assemble({ text }: Structure, contents: Map<string, Buffer>): Buffer {
  const chunks: Buffer[] = [];
  const write = (line: string) => chunks.push(Buffer.from(`${line}\r\n`));
  const visit = (part: Group | TextPart): void => {
    if ('part' in part) {
      write(`Content-Type: ${part.type}${parametersOf(part)}`);
      if (TOKEN.test(part.encoding)) write(`Content-Transfer-Encoding: ${part.encoding}`);
      write('');
      chunks.push(contents.get(part.part) ?? Buffer.alloc(0));
      write('');
      return;
    }
    // Nobody can guess it, so no content can contain it.
    const boundary = randomUUID();
    const isKnown = /^multipart\/(alternative|related)$/.test(part.type);
    write(`Content-Type: ${isKnown ? part.type : 'multipart/mixed'}; boundary="${boundary}"`);
    write('');
    for (const child of part.parts) {
      write(`--${boundary}`);
      visit(child);
    }
    write(`--${boundary}--`);
  };
  visit(text);
  return Buffer.concat(chunks);
}

/** Those that change how the text is read. */
function parametersOf({ parameters }: TextPart): string {
  return ['charset', 'format', 'delsp']
    .map((name) => [name, parameters[name]] as const)
    .filter(([, value]) => value && TOKEN.test(value))
    .map(([name, value]) => `; ${name}="${value}"`)
    .join('');
}
