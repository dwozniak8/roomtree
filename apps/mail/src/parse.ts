// Runs in a worker, see `reader.ts`, so it cannot import other files of the service: Node would not
// find them while the tests run the TypeScript files.
import PostalMime, { type Address, addressParser, type Email } from 'postal-mime';
import sanitize, { type IOptions } from 'sanitize-html';

export interface Person {
  name: string;
  /** Empty when the header does not contain a usable one. */
  address: string;
}

/** The fields of a header that a stranger can make as long as they want, as the parser names them. */
const FIELDS = {
  subject: 'subject',
  from: 'from',
  replyTo: 'reply-to',
  to: 'to',
  cc: 'cc',
  bcc: 'bcc',
} as const;
type Field = keyof typeof FIELDS;

// A page has up to 200 messages, so without these limits a few crafted ones fill the memory.
const MAX_PEOPLE = 100;
/** For the names and addresses of a field together. */
const MAX_PEOPLE_TEXT = 10_000;
const MAX_SUBJECT = 1_000;
const MAX_NAME = 255;
const MAX_ADDRESS = 320;
/** No longer one fits into a reference. */
const MAX_MESSAGE_ID = 255;
/** The start of a conversation and its latest messages, which is what programs look for. */
const MAX_REFERENCES = 20;

export interface Header {
  subject: string;
  from: Person[];
  replyTo: Person[];
  to: Person[];
  cc: Person[];
  bcc: Person[];
  /** ISO 8601, or null when it is missing or makes no sense. */
  date: string | null;
  /** As it was sent, with its angle brackets. */
  messageId: string | null;
  /** The IDs of earlier messages of the conversation, unchecked. */
  references: string[];
  /** Fields that have more than is returned here, or that may have more. */
  incomplete: Field[];
}

export interface Content {
  text: string | null;
  html: string | null;
  hasRemoteImages: boolean;
}

/**
 * The header of each message, or null for one beyond the limits of the parser. One of `maxBytes`
 * was cut there.
 */
export async function parseHeaders({
  headers,
  maxBytes,
}: {
  headers: Uint8Array[];
  maxBytes: number;
}): Promise<(Header | null)[]> {
  return Promise.all(
    headers.map(async (header) => {
      const email = await parse(header);
      return email && toHeader(email, header.length >= maxBytes);
    }),
  );
}

/** The text of a message, or null when it is beyond the limits of the parser. */
export async function parseContent({
  message,
  remoteImages,
}: {
  message: Uint8Array;
  remoteImages: boolean;
}): Promise<Content | null> {
  const email = await parse(message);
  if (!email) return null;
  const cleaned = email.html === undefined ? null : cleanHtml(email.html, remoteImages);
  return {
    text: email.text ?? null,
    html: cleaned?.html ?? null,
    hasRemoteImages: cleaned?.hasRemoteImages ?? false,
  };
}

async function parse(message: Uint8Array): Promise<Email | null> {
  try {
    return await PostalMime.parse(message, { maxNestingDepth: 100, maxPartCount: 1_000 });
  } catch (error) {
    if (String((error as { code?: unknown }).code).startsWith('EMAX')) return null;
    throw error;
  }
}

function toHeader({ headers, date, messageId, ...email }: Email, isCut: boolean): Header {
  const incomplete = new Set<Field>();
  const text = (field: Field, value: string, maximum: number): string => {
    const clean = value.replace(/\p{Cc}+/gu, ' ');
    if (clean.length <= maximum) return clean;
    incomplete.add(field);
    return clean.slice(0, maximum).toWellFormed();
  };
  /** The members of a group are listed like everyone else. */
  const people = (field: Field, addresses: Address[] = []): Person[] => {
    const all = addresses.flatMap(
      (entry): { name: string; address?: string }[] => entry.group ?? [entry],
    );
    const people: Person[] = [];
    let length = 0;
    for (const { name, address = '' } of all) {
      const isLong = address.length > MAX_ADDRESS;
      if (isLong) incomplete.add(field);
      const person = {
        name: text(field, name, MAX_NAME),
        // Shortened, it would be the address of someone else.
        address: isLong ? '' : address,
      };
      length += person.name.length + person.address.length;
      if (people.length === MAX_PEOPLE || length > MAX_PEOPLE_TEXT) {
        incomplete.add(field);
        break;
      }
      people.push(person);
    }
    return people;
  };
  const fields = Object.keys(FIELDS) as Field[];
  // The parser returns only the first author.
  const authors = headers.filter(({ key }) => key === 'from');
  if (authors.flatMap(({ value }) => addressParser(value)).length > 1) incomplete.add('from');
  if (isCut) {
    // The last one was cut, and those that are missing may come after it.
    const complete = new Set(headers.map(({ key }) => key));
    complete.delete(headers.at(-1)?.key ?? '');
    for (const field of fields) if (!complete.has(FIELDS[field])) incomplete.add(field);
  }
  return {
    subject: text('subject', email.subject ?? '', MAX_SUBJECT),
    from: people('from', email.from && [email.from]),
    replyTo: people('replyTo', email.replyTo),
    to: people('to', email.to),
    cc: people('cc', email.cc),
    bcc: people('bcc', email.bcc),
    // The parser returns what it cannot understand as it is.
    date: date && /^\d{4}-\d\d-\d\dT/.test(date) ? date : null,
    messageId: messageId && messageId.length <= MAX_MESSAGE_ID ? messageId : null,
    references: toReferences(email.references ?? email.inReplyTo),
    incomplete: fields.filter((field) => incomplete.has(field)),
  };
}

function toReferences(value = ''): string[] {
  const ids = (value.match(/<[^<>\s]+>/g) ?? []).filter(({ length }) => length <= MAX_MESSAGE_ID);
  return ids.length <= MAX_REFERENCES ? ids : [ids[0] ?? '', ...ids.slice(1 - MAX_REFERENCES)];
}

// Every value consists of plain words, numbers and colors. No function except those for colors is
// left, so nothing can be loaded.
const TOKEN =
  '(?:#[0-9a-f]{3,8}|[a-z-]+|-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[a-z]+|%)?|(?:rgb|hsl)a?\\([\\d\\s.,%/]+\\))';
const VALUE = new RegExp(`^(?=.{1,200}$)${TOKEN}(?:[\\s,]+${TOKEN})*$`, 'i');
const FONTS = /^(?=.{1,200}$)[\w\s"',.-]+$/;

// Nothing here can place an element over the rest of the page.
const STYLES = [
  'background background-color border border-bottom border-collapse border-color border-left',
  'border-radius border-right border-spacing border-style border-top border-width color direction',
  'display font font-size font-style font-weight height letter-spacing line-height list-style-type',
  'margin margin-bottom margin-left margin-right margin-top max-height max-width min-height',
  'min-width padding padding-bottom padding-left padding-right padding-top text-align',
  'text-decoration text-indent text-transform vertical-align white-space width word-break',
]
  .join(' ')
  .split(' ');

const OPTIONS: IOptions = {
  allowedTags: [
    ...['a', 'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'big', 'blockquote', 'br'],
    ...['caption', 'center', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'dfn', 'div', 'dl'],
    ...['dt', 'em', 'figcaption', 'figure', 'font', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'],
    ...['header', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'main', 'mark', 'ol', 'p', 'pre', 'q'],
    ...['s', 'samp', 'section', 'small', 'span', 'strike', 'strong', 'sub', 'sup', 'table'],
    ...['tbody', 'td', 'tfoot', 'th', 'thead', 'time', 'tr', 'tt', 'u', 'ul', 'var', 'wbr'],
  ],
  // Their text is not meant to be read.
  nonTextTags: [
    ...['iframe', 'math', 'noembed', 'noframes', 'noscript', 'object', 'option', 'script'],
    ...['style', 'svg', 'template', 'textarea', 'title', 'xmp'],
  ],
  allowedAttributes: {
    '*': ['align', 'bgcolor', 'dir', 'height', 'lang', 'style', 'title', 'valign', 'width'],
    a: ['href', 'rel', 'target'],
    col: ['span'],
    colgroup: ['span'],
    font: ['color', 'face', 'size'],
    img: ['alt', 'src'],
    ol: ['start', 'type'],
    table: ['border', 'cellpadding', 'cellspacing'],
    td: ['colspan', 'rowspan'],
    th: ['colspan', 'rowspan'],
  },
  allowedStyles: {
    '*': { ...Object.fromEntries(STYLES.map((name) => [name, [VALUE]])), 'font-family': [FONTS] },
  },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  allowedSchemesByTag: { img: ['cid', 'http', 'https'] },
  allowProtocolRelative: false,
  // More than any program for writing emails produces.
  nestingLimit: 200,
};

/**
 * Cleans HTML that a person sends with the same lists. It may quote a stranger, and a program that
 * shows it may have no barrier of its own.
 */
export async function cleanOutgoing({
  html: dirty,
}: {
  html: string;
}): Promise<{ html: string; contentIds: string[] }> {
  const { html, contentIds } = cleanHtml(dirty, true);
  return { html, contentIds };
}

/** Keeps only the elements, attributes, styles and addresses on fixed lists. */
export function cleanHtml(
  dirty: string,
  remoteImages: boolean,
): { html: string; hasRemoteImages: boolean; contentIds: string[] } {
  let hasRemoteImages = false;
  const contentIds = new Set<string>();
  const html = sanitize(dirty, {
    ...OPTIONS,
    transformTags: {
      a: (tagName, { href, ...attribs }) => {
        const url = absolute(href, /^(https?|mailto|tel):$/);
        const link = { href: url ?? '', target: '_blank', rel: 'noopener noreferrer nofollow' };
        return { tagName, attribs: url ? { ...attribs, ...link } : attribs };
      },
      img: (tagName, { src, ...attribs }) => {
        // A browser completes such an address with the protocol of the page.
        const isShort = /^[\\/]{2}/.test(compact(src));
        const remote = absolute(isShort ? `https:${compact(src)}` : src, /^https?:$/);
        if (remote) hasRemoteImages = true;
        const local = remote ? null : absolute(src, /^cid:$/);
        if (local) contentIds.add(decode(local.slice('cid:'.length)));
        const kept = remoteImages ? (remote ?? local) : local;
        return { tagName, attribs: kept ? { src: kept, ...attribs } : {} };
      },
    },
    exclusiveFilter: ({ tag, attribs }) => tag === 'img' && !attribs.src,
  });
  return { html, hasRemoteImages, contentIds: [...contentIds] };
}

/** Browsers ignore these characters in an address. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what has to be removed.
const compact = (url = '') => url.replace(/[\x00-\x20]+/g, '');

/** The address as a browser understands it, if it is complete and has one of the protocols. */
function absolute(url: string | undefined, protocols: RegExp): string | null {
  const parsed = URL.parse(url ?? '');
  return parsed && protocols.test(parsed.protocol) ? parsed.href : null;
}

function decode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
