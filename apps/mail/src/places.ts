import { HttpError } from '@roomtree/service-kit';
import pLimit, { type LimitFunction } from 'p-limit';

export interface Places {
  /**
   * Waits for a place, first among the work for the same mailbox and then among all. Throws
   * `service_unavailable` when too many wait, or when it takes too long.
   */
  take(mailboxId: string): Promise<{ release: () => void }>;
}

interface Options {
  /** Places for all mailboxes together. */
  atOnce: number;
  /** One mailbox cannot have all of them. */
  perMailbox: number;
  /** How many can wait. */
  queue: number;
  waitMs: number;
}

/** Limits how much work is in memory at once. */
export function createPlaces({ atOnce, perMailbox, queue, waitMs }: Options): Places {
  const all = pLimit(atOnce);
  const mailboxes = new Map<string, LimitFunction>();
  /** Work that waits or has a place. */
  let taken = 0;
  return {
    async take(mailboxId) {
      if (taken >= atOnce + queue) throw busy();
      taken += 1;
      const mailbox = mailboxes.get(mailboxId) ?? pLimit(perMailbox);
      mailboxes.set(mailboxId, mailbox);
      const turn = Promise.withResolvers<void>();
      const end = Promise.withResolvers<void>();
      const release = () => end.resolve();
      void mailbox(() =>
        all(() => {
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
    },
  };
}

export const busy = () =>
  new HttpError('service_unavailable', { cause: new Error('Too many messages are waiting') });
