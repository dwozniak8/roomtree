interface Answer<T> {
  data?: T;
  error?: { code: string };
  response: Response;
}

export type Loaded<T> = { data: T } | { code: string };

/** A random part of a delay that doubles with every attempt, up to 30 seconds. */
export function randomDelay(firstMs: number, attempt: number): number {
  return Math.random() * Math.min(30_000, firstMs * 2 ** attempt);
}

/** How long one list may take, with its token. A lost network can keep a request for minutes. */
export const LIST_MS = 30_000;

/** Fails when something takes too long, also when it does not listen to the signal. */
export async function limited<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('There was no answer in time'));
    }, ms);
  });
  try {
    return await Promise.race([run(controller.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The SDK gives this code to an answer that is not from the service, such as one of a proxy. */
export const UNEXPECTED = 'unexpected_response';

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export interface LoadOptions<T> {
  /** Another answer is as good as none: something between here and the service has sent it. */
  isValid: (data: T) => boolean;
  isNeeded: () => boolean;
  /** Does not wait for the other lists. */
  isUrgent: boolean;
}

/**
 * Loads one list after another, so that a client that comes back does not ask for everything at
 * once. It tries again for as long as the service is busy or cannot be reached.
 */
export class Work {
  #last: Promise<unknown> = Promise.resolve();
  readonly #waiting = new Set<() => void>();

  constructor(readonly retryDelayMs: number) {}

  /** Undefined when nobody needs the result any more, otherwise the data or a final refusal. */
  async load<T>(
    request: (signal: AbortSignal) => Promise<Answer<T>>,
    { isNeeded, isUrgent, isValid }: LoadOptions<T>,
  ): Promise<Loaded<T> | undefined> {
    // An exception, such as a failed connection, counts as no answer.
    const ask = async () =>
      isNeeded() ? limited(LIST_MS, request).catch(() => undefined) : undefined;
    for (let attempt = 0; isNeeded(); attempt++) {
      const answer = await (isUrgent ? ask() : this.#inTurn(ask));
      if (!isNeeded()) return undefined;
      if (answer?.data !== undefined && isValid(answer.data)) return { data: answer.data };
      const status = answer?.response.status;
      const code = answer?.error?.code;
      // Only the service can say that a room is not available. A proxy says it during a restart.
      if ((status === 403 || status === 404) && code && code !== UNEXPECTED) return { code };
      await this.pause(randomDelay(this.retryDelayMs, attempt));
    }
    return undefined;
  }

  pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = () => {
        clearTimeout(timer);
        this.#waiting.delete(end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.#waiting.add(end);
    });
  }

  /** Ends all pauses, because the service can be reached again. */
  hurry(): void {
    for (const end of [...this.#waiting]) end();
  }

  #inTurn<T>(run: () => Promise<T>): Promise<T> {
    const turn = this.#last.then(run);
    this.#last = turn;
    return turn;
  }
}
