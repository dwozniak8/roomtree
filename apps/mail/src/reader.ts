import { HttpError } from '@roomtree/service-kit';
import pLimit from 'p-limit';
import { Piscina } from 'piscina';
import type { Content, cleanOutgoing, Header, parseContent, parseHeaders } from './parse.js';
import { busy, createPlaces } from './places.js';

/** Each kind of work has its own threads, so that messages that take long do not stop the lists. */
const THREADS = 2;
/** How long one message may take. The usual ones need a few milliseconds. */
const LIMIT_MS = 10_000;
/** Enough for 25 MB of ordinary HTML. */
const HEAP_MB = 512;
const QUEUE = 100;
/** Texts above this size are loaded one after another, because each is in memory several times. */
const LARGE_BYTES = 1024 * 1024;
const LARGE_AT_ONCE = 2;
const LARGE_QUEUE = 10;
/** What is loaded of a header. Ordinary ones have a few kilobytes. */
export const HEADER_BYTES = 64 * 1024;
/** Pages of headers in memory at once, for all requests. */
const PAGES_AT_ONCE = 16;
/** The places that one mailbox can have, which is also how many connections it has. */
const PAGES_PER_MAILBOX = 2;
/** After this time a page that is still being loaded gives its place away. */
const SLOW_MS = 2_000;
/** How long a page waits for its place. */
const WAIT_MS = 20_000;
const OUT_OF_MEMORY = 'ERR_WORKER_OUT_OF_MEMORY';

/** For a header that nobody could read. */
const UNREADABLE: Header = {
  subject: '',
  from: [],
  replyTo: [],
  to: [],
  cc: [],
  bcc: [],
  date: null,
  messageId: null,
  references: [],
  incomplete: ['subject', 'from', 'replyTo', 'to', 'cc', 'bcc'],
};

export interface Reader {
  /** Each of at most `HEADER_BYTES`. One beyond the limits of the parser is empty. */
  headers(headers: Buffer[]): Promise<Header[]>;
  /** Throws `message_too_large` for a message that needs too much time or memory. */
  content(message: Buffer, remoteImages: boolean): Promise<Content>;
  /** Cleans HTML that a person sends. `contentIds` are those of the images in it. */
  outgoing(html: string): Promise<{ html: string; contentIds: string[] }>;
  /** Runs `work`, which loads and parses a text of this size, when there is enough memory for it. */
  whenRoom<T>(bytes: number, work: () => Promise<T>): Promise<T>;
  /**
   * The same for a page of headers. A mail server that is slow must not hold up everyone else, so a
   * page has its place while it is parsed, but not for longer than a moment while it is loaded.
   */
  whenRoomForHeaders<Page, Result>(
    mailboxId: string,
    load: () => Promise<Page>,
    parse: (page: Page) => Promise<Result>,
  ): Promise<Result>;
  close(): Promise<void>;
}

/**
 * Parses messages in other threads. Their content comes from strangers: a crafted one must not stop
 * the service, so each has a limit for time and memory, and the thread is stopped at the limit.
 */
export function createReader({
  limitMs = LIMIT_MS,
  heapMb = HEAP_MB,
  queue = QUEUE,
  slowMs = SLOW_MS,
  waitMs = WAIT_MS,
} = {}): Reader {
  const file = import.meta.url.endsWith('.ts') ? './parse.ts' : './parse.js';
  const pool = new Piscina({
    filename: new URL(file, import.meta.url).href,
    minThreads: 0,
    maxThreads: THREADS * 2,
    idleTimeout: 60_000,
    resourceLimits: { maxOldGenerationSizeMb: heapMb },
    // The threads need no secrets.
    env: {},
  });
  pool.on('error', (error) => {
    // The thread ran out of memory right at the time limit, so its message is refused already.
    if ((error as { code?: unknown }).code === OUT_OF_MEMORY) return;
    throw new Error(`A thread that parses messages failed: ${placeOf(error)}`);
  });
  const large = pLimit(LARGE_AT_ONCE);
  const pages = createPlaces({
    atOnce: PAGES_AT_ONCE,
    perMailbox: PAGES_PER_MAILBOX,
    queue,
    waitMs,
  });
  const contents = pLimit(THREADS);
  const lanes = { parseHeaders: pLimit(THREADS), parseContent: contents, cleanOutgoing: contents };

  async function run<T extends typeof parseHeaders | typeof parseContent | typeof cleanOutgoing>(
    name: keyof typeof lanes,
    input: Parameters<T>[0],
  ): Promise<Awaited<ReturnType<T>> | null> {
    const lane = lanes[name];
    if (lane.pendingCount >= queue) throw busy();
    return lane(async () => {
      try {
        return await pool.run(input, { name, signal: AbortSignal.timeout(limitMs) });
      } catch (error) {
        const { name: type, code } = error as Error & { code?: unknown };
        if (type === 'AbortError' || code === OUT_OF_MEMORY) return null;
        throw new Error(`Parsing a message failed: ${placeOf(error)}`);
      }
    });
  }

  return {
    async headers(headers) {
      const input = { headers, maxBytes: HEADER_BYTES };
      const parsed = await run<typeof parseHeaders>('parseHeaders', input);
      return headers.map((_, index) => parsed?.[index] ?? UNREADABLE);
    },
    async content(message, remoteImages) {
      const content = await run<typeof parseContent>('parseContent', { message, remoteImages });
      if (!content) throw new HttpError('message_too_large');
      return content;
    },
    async outgoing(html) {
      const cleaned = await run<typeof cleanOutgoing>('cleanOutgoing', { html });
      if (!cleaned) throw new HttpError('message_too_large');
      return cleaned;
    },
    async whenRoom(bytes, work) {
      if (bytes <= LARGE_BYTES) return work();
      if (large.pendingCount >= LARGE_QUEUE) throw busy();
      return large(work);
    },
    async whenRoomForHeaders(mailboxId, load, parse) {
      const place = await pages.take(mailboxId);
      try {
        const timer = setTimeout(place.release, slowMs);
        const page = await load().finally(() => clearTimeout(timer));
        return await parse(page);
      } finally {
        place.release();
      }
    },
    close: () => pool.destroy(),
  };
}

/** Its type and where it was thrown, without its text, which can contain a part of the message. */
export function placeOf(error: unknown): string {
  if (!(error instanceof Error)) return 'not an error';
  const { name, message, stack = '' } = error;
  const start = message ? `${name}: ${message}\n` : `${name}\n`;
  // Otherwise nobody knows where the text ends.
  if (!stack.startsWith(start)) return name;
  const places = stack
    .slice(start.length)
    .split('\n')
    .flatMap((line) => line.match(/[^/\\(\s]+:\d+:\d+(?=\)?$)/) ?? []);
  return [name, ...places.slice(0, 3)].join(' at ');
}
