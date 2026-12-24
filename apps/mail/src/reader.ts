import { HttpError } from '@roomtree/service-kit';
import pLimit, { type LimitFunction } from 'p-limit';
import { Tinypool } from 'tinypool';
import type { Content, Header, parseContent, parseHeaders } from './parse.js';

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
  incomplete: ['subject', 'from', 'replyTo', 'to', 'cc', 'bcc'],
};

export interface Reader {
  /** Each of at most `HEADER_BYTES`. One beyond the limits of the parser is empty. */
  headers(headers: Buffer[]): Promise<Header[]>;
  /** Throws `message_too_large` for a message that needs too much time or memory. */
  content(message: Buffer, remoteImages: boolean): Promise<Content>;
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
  const pool = new Tinypool({
    filename: new URL(file, import.meta.url).href,
    minThreads: 0,
    maxThreads: THREADS * 2,
    idleTimeout: 60_000,
    resourceLimits: { maxOldGenerationSizeMb: heapMb },
    // The threads need no secrets.
    env: {},
  });
  const large = pLimit(LARGE_AT_ONCE);
  const pages = pLimit(PAGES_AT_ONCE);
  const mailboxes = new Map<string, LimitFunction>();
  /** Pages that wait or have a place. */
  let taken = 0;
  const lanes = { parseHeaders: pLimit(THREADS), parseContent: pLimit(THREADS) };

  async function run<T extends typeof parseHeaders | typeof parseContent>(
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
        if (type === 'AbortError' || code === 'ERR_WORKER_OUT_OF_MEMORY') return null;
        // Its text can contain a part of the message.
        throw new Error(`Parsing a message failed: ${type}`);
      }
    });
  }

  /** Waits for a place, first among the pages of the same mailbox and then among all. */
  async function takePlace(mailboxId: string): Promise<{ release: () => void }> {
    if (taken >= PAGES_AT_ONCE + queue) throw busy();
    taken += 1;
    const mailbox = mailboxes.get(mailboxId) ?? pLimit(PAGES_PER_MAILBOX);
    mailboxes.set(mailboxId, mailbox);
    const turn = Promise.withResolvers<void>();
    const end = Promise.withResolvers<void>();
    const release = () => end.resolve();
    void mailbox(() =>
      pages(() => {
        turn.resolve();
        return end.promise;
      }),
    ).finally(() => {
      if (!mailbox.activeCount && !mailbox.pendingCount) mailboxes.delete(mailboxId);
    });
    void end.promise.then(() => {
      taken -= 1;
    });
    const timer = setTimeout(() => {
      turn.reject(busy());
      // Its turn is then over as soon as it comes.
      release();
    }, waitMs);
    await turn.promise.finally(() => clearTimeout(timer));
    return { release };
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
    async whenRoom(bytes, work) {
      if (bytes <= LARGE_BYTES) return work();
      if (large.pendingCount >= LARGE_QUEUE) throw busy();
      return large(work);
    },
    async whenRoomForHeaders(mailboxId, load, parse) {
      const place = await takePlace(mailboxId);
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

const busy = () =>
  new HttpError('service_unavailable', { cause: new Error('Too many messages are waiting') });
