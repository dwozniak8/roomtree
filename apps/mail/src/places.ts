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
  /** How many can wait. One mailbox can use a quarter of it, so there is room for others. */
  queue: number;
  waitMs: number;
}

/** Above this size, only a few messages or attachments are in memory at once. */
const LARGE_BYTES = 1024 * 1024;

/** Which places something of this size needs. */
export const placesFor = (size: number) => (size > LARGE_BYTES ? 'large' : 'small');

/** Limits how much work is in memory at once. */
export function createPlaces({ atOnce, perMailbox, queue, waitMs }: Options): Places {
  const all = pLimit(atOnce);
  const mailboxes = new Map<string, LimitFunction>();
  const mostOfMailbox = perMailbox + Math.ceil(queue / 4);
  /** Work that waits or has a place. */
  let taken = 0;
  return {
    async take(mailboxId) {
      const mailbox = mailboxes.get(mailboxId) ?? pLimit(perMailbox);
      const ofMailbox = mailbox.activeCount + mailbox.pendingCount;
      if (taken >= atOnce + queue || ofMailbox >= mostOfMailbox) throw busy();
      taken += 1;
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
