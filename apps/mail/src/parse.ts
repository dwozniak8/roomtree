// Runs in a worker, see `reader.ts`, so it cannot import other files of the service: Node would not
// find them while the tests run the TypeScript files.
import PostalMime, { type Address, type Email } from 'postal-mime';
import sanitize, { type IOptions } from 'sanitize-html';

export interface Person {
  name: string;
  /** Empty when the header does not contain a usable one. */
  address: string;
}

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
}

export interface Content {
  text: string | null;
  html: string | null;
  hasRemoteImages: boolean;
}

/** The header of each message, or null for one beyond the limits of the parser. */
export async function parseHeaders(headers: Uint8Array[]): Promise<(Header | null)[]> {
  return Promise.all(
    headers.map(async (header) => {
      const email = await parse(header);
      return email && toHeader(email);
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

function toHeader(email: Email): Header {
  const { subject = '', from, replyTo, to, cc, bcc, date, messageId } = email;
  return {
    subject,
    from: people(from && [from]),
    replyTo: people(replyTo),
    to: people(to),
    cc: people(cc),
    bcc: people(bcc),
    // The parser returns what it cannot understand as it is.
    date: date && /^\d{4}-\d\d-\d\dT/.test(date) ? date : null,
    messageId: messageId ?? null,
  };
}

/** The members of a group are listed like everyone else. */
function people(addresses: Address[] = []): Person[] {
  return addresses
    .flatMap((entry): { name: string; address?: string }[] => entry.group ?? [entry])
    .map(({ name, address = '' }) => ({ name, address }));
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

/** Keeps only the elements, attributes, styles and addresses on fixed lists. */
export function cleanHtml(
  dirty: string,
  remoteImages: boolean,
): { html: string; hasRemoteImages: boolean } {
  let hasRemoteImages = false;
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
        const kept = remote ? (remoteImages ? remote : null) : absolute(src, /^cid:$/);
        return { tagName, attribs: kept ? { src: kept, ...attribs } : {} };
      },
    },
    exclusiveFilter: ({ tag, attribs }) => tag === 'img' && !attribs.src,
  });
  return { html, hasRemoteImages };
}

/** Browsers ignore these characters in an address. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what has to be removed.
const compact = (url = '') => url.replace(/[\x00-\x20]+/g, '');

/** The address as a browser understands it, if it is complete and has one of the protocols. */
function absolute(url: string | undefined, protocols: RegExp): string | null {
  const parsed = URL.parse(url ?? '');
  return parsed && protocols.test(parsed.protocol) ? parsed.href : null;
}
