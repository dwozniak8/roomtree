import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Transform, type TransformCallback } from 'node:stream';
import { HttpError } from '@roomtree/service-kit';

/** An upload without progress for this long is ended. */
const IDLE_MS = 60_000;
/** The longest upload. Its object is protected from the cleanup for longer, see `uploads.ts`. */
const LIMIT_MS = 60 * 60 * 1000;

/** Passes content on while counting and hashing it, and fails when it is not `size` bytes long. */
class Meter extends Transform {
  readonly #hash = createHash('sha256');
  #left: number;

  constructor(
    size: number,
    readonly onProgress: () => void,
  ) {
    super();
    this.#left = size;
  }

  override _transform(chunk: Buffer, _encoding: string, callback: TransformCallback): void {
    this.onProgress();
    this.#left -= chunk.length;
    if (this.#left < 0) {
      callback(new HttpError('size_mismatch'));
      return;
    }
    this.#hash.update(chunk);
    callback(null, chunk);
  }

  override _flush(callback: TransformCallback): void {
    callback(this.#left ? new HttpError('size_mismatch') : null);
  }

  sha256(): string {
    return this.#hash.digest('hex');
  }
}

/**
 * Streams the body of a request to `store` and returns its SHA-256. Rejects when either side fails,
 * or when nothing moves for `idleMs`. The request itself stays open for the answer, unless its
 * client is at fault for the delay.
 */
export async function receive(
  request: IncomingMessage,
  size: number,
  store: (body: Transform, signal: AbortSignal) => Promise<void>,
  { idleMs = IDLE_MS }: { idleMs?: number | undefined } = {},
): Promise<string> {
  const controller = new AbortController();
  const meter = new Meter(size, () => idle.refresh());
  const fail = (error: Error) => {
    controller.abort(error);
    meter.destroy(error);
  };
  const stopWaiting = () => {
    // Either everything arrived, or the storage does not take what has arrived.
    if (request.complete || meter.writableNeedDrain) {
      const cause = new Error('The storage did not accept the content in time');
      fail(new HttpError('service_unavailable', { cause }));
      return;
    }
    // service-kit logs this as an interrupted upload.
    request.destroy();
  };
  const idle = setTimeout(stopWaiting, idleMs);
  const limit = setTimeout(stopWaiting, LIMIT_MS);
  const onClose = () => {
    if (!request.complete) fail(new Error('The client disconnected'));
  };
  // Node.js reports a lost connection also as an error, which needs a listener.
  const onError = () => {};
  request.on('close', onClose).on('error', onError);
  try {
    if (request.destroyed) onClose();
    const received = new Promise<void>((resolve, reject) => {
      meter.once('finish', resolve).once('error', reject);
    });
    request.pipe(meter);
    // The storage can confirm before the client has ended its body, which may still be too long.
    await Promise.all([store(meter, controller.signal), received]);
    return meter.sha256();
  } catch (error) {
    // Whichever side noticed first, the reason is the one that ended the transfer.
    throw controller.signal.aborted ? controller.signal.reason : (meter.errored ?? error);
  } finally {
    clearTimeout(idle);
    clearTimeout(limit);
    request.unpipe(meter);
    request.off('close', onClose);
    meter.destroy();
    // The rest of the body is read and dropped. Otherwise a client that sends everything before it
    // reads the answer would wait forever.
    request.resume();
  }
}
