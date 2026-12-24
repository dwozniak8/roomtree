import pLimit, { type LimitFunction } from 'p-limit';
import { BusyError } from './errors.js';

export interface Places {
  /**
   * Waits for a place, first among the work for the same `key` and then among all. Throws
   * `service_unavailable` when too many wait, or when it takes too long.
   */
  take(key: string): Promise<{ release: () => void }>;
}

export interface PlaceOptions {
  /** Places for all keys together. */
  atOnce: number;
  /** One key, such as a person or a mailbox, cannot have all of them. */
  perKey: number;
  /** How many can wait. One key can use a quarter of it, so there is room for others. */
  queue: number;
  waitMs: number;
  /** Keys with other numbers. What waits for them has a line of its own and is not in `queue`. */
  special?: Record<string, KeyOptions> | undefined;
}

export interface KeyOptions {
  perKey: number;
  queue: number;
}

/** Limits how much work is in memory at once. */
export function createPlaces(options: PlaceOptions): Places {
  const { atOnce, queue, waitMs } = options;
  const all = pLimit(atOnce);
  const keys = new Map<string, LimitFunction>();
  const special = new Map(Object.entries(options.special ?? {}));
  const ordinary = { perKey: options.perKey, queue: Math.ceil(queue / 4) };
  /** Work that waits or has a place, without that of the special keys. */
  let taken = 0;
  return {
    async take(key) {
      const numbers = special.get(key);
      const { perKey, queue: line } = numbers ?? ordinary;
      const own = keys.get(key) ?? pLimit(perKey);
      const ofKey = own.activeCount + own.pendingCount;
      if (ofKey >= perKey + line || (!numbers && taken >= atOnce + queue)) throw busy();
      if (!numbers) taken += 1;
      keys.set(key, own);
      const turn = Promise.withResolvers<void>();
      const end = Promise.withResolvers<void>();
      const release = () => end.resolve();
      void own(() =>
        all(() => {
          turn.resolve();
          return end.promise;
        }),
      ).finally(() => {
        if (!own.activeCount && !own.pendingCount) keys.delete(key);
      });
      void end.promise.then(() => {
        if (!numbers) taken -= 1;
      });
      const timer = setTimeout(() => {
        turn.reject(busy());
        // Its turn is then over as soon as it comes.
        release();
      }, waitMs);
      await turn.promise.finally(() => clearTimeout(timer));
      return { release };
    },
  };
}

export const busy = () => new BusyError();
