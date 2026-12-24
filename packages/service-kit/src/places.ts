import pLimit, { type LimitFunction } from 'p-limit';
import { HttpError } from './errors.js';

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
}

/** Limits how much work is in memory at once. */
export function createPlaces({ atOnce, perKey, queue, waitMs }: PlaceOptions): Places {
  const all = pLimit(atOnce);
  const keys = new Map<string, LimitFunction>();
  const mostOfKey = perKey + Math.ceil(queue / 4);
  /** Work that waits or has a place. */
  let taken = 0;
  return {
    async take(key) {
      const own = keys.get(key) ?? pLimit(perKey);
      const ofKey = own.activeCount + own.pendingCount;
      if (taken >= atOnce + queue || ofKey >= mostOfKey) throw busy();
      taken += 1;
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
        taken -= 1;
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

export const busy = () =>
  new HttpError('service_unavailable', { cause: new Error('Too much is waiting') });
