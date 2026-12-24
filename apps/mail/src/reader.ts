import { HttpError } from '@roomtree/service-kit';
import pLimit from 'p-limit';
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

export interface Reader {
  /** Null for a header beyond the limits of the parser. */
  headers(headers: Buffer[]): Promise<(Header | null)[]>;
  /** Throws `message_too_large` for a message that needs too much time or memory. */
  content(message: Buffer, remoteImages: boolean): Promise<Content>;
  /** Runs `work`, which loads and parses a text of this size, when there is enough memory for it. */
  whenRoom<T>(bytes: number, work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Parses messages in other threads. Their content comes from strangers: a crafted one must not stop
 * the service, so each has a limit for time and memory, and the thread is stopped at the limit.
 */
export function createReader({ limitMs = LIMIT_MS, heapMb = HEAP_MB, queue = QUEUE } = {}): Reader {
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

  return {
    async headers(headers) {
      const parsed = await run<typeof parseHeaders>('parseHeaders', headers);
      return parsed ?? headers.map(() => null);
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
    close: () => pool.destroy(),
  };
}

const busy = () =>
  new HttpError('service_unavailable', { cause: new Error('Too many messages are waiting') });
