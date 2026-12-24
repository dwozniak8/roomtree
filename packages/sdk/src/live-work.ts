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

/** How long one list may take. A lost network can otherwise keep a request for minutes. */
const LIST_MS = 30_000;

export interface LoadOptions {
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

  constructor(private readonly retryDelayMs: number) {}

  /** Undefined when nobody needs the result any more, otherwise the data or a final refusal. */
  async load<T>(
    request: (signal: AbortSignal) => Promise<Answer<T>>,
    { isNeeded, isUrgent }: LoadOptions,
  ): Promise<Loaded<T> | undefined> {
    // An exception, such as a failed connection, counts as no answer.
    const ask = async () =>
      isNeeded() ? request(AbortSignal.timeout(LIST_MS)).catch(() => undefined) : undefined;
    for (let attempt = 0; isNeeded(); attempt++) {
      const answer = await (isUrgent ? ask() : this.#inTurn(ask));
      if (!isNeeded()) return undefined;
      if (answer?.data !== undefined) return { data: answer.data };
      const status = answer?.response.status;
      if (status === 403 || status === 404) return { code: answer?.error?.code ?? '' };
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
