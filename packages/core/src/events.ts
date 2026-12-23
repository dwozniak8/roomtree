import { asc, eq, gt, sql } from 'drizzle-orm';
import type { Database, Db } from './db.js';
import { eventCursors, events } from './schema.js';

const EVENT_LOCK = 7_266_002;

export type CoreEvent =
  | { id: bigint; type: 'room.deleted'; payload: { roomId: string; spaceId: string } }
  | { id: bigint; type: 'user.deleted'; payload: { userId: string } };

/**
 * Makes event IDs follow commit order, so a cursor cannot skip an event.
 * Call it inside a transaction, right before inserting events.
 */
export async function lockEvents(tx: Db): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${EVENT_LOCK})`);
}

/** A new service starts from the latest event: it has no older data to clean up. */
export async function registerConsumer(db: Db, service: string): Promise<void> {
  await db
    .insert(eventCursors)
    .values({ service, lastEventId: sql`(select coalesce(max(id), 0) from ${events})` })
    .onConflictDoNothing();
}

/**
 * Handles the next batch in order and returns how many events were handled.
 * Delivery is at least once, so `handle` must be idempotent. When it throws,
 * earlier progress is kept and the failed event is retried on the next call.
 * Returns 0 when another replica is already working.
 */
export async function consumeEvents(
  db: Database,
  service: string,
  handle: (event: CoreEvent) => Promise<void>,
  batchSize = 100,
): Promise<number> {
  const outcome = await db.transaction(async (tx) => {
    const [cursor] = await tx
      .select()
      .from(eventCursors)
      .where(eq(eventCursors.service, service))
      .for('update', { skipLocked: true });
    if (!cursor) return { handled: 0 };
    const batch = await tx
      .select({ id: events.id, type: events.type, payload: events.payload })
      .from(events)
      .where(gt(events.id, cursor.lastEventId))
      .orderBy(asc(events.id))
      .limit(batchSize);
    let handled = 0;
    let lastEventId = cursor.lastEventId;
    let failure: { error: unknown } | undefined;
    for (const event of batch as CoreEvent[]) {
      try {
        await handle(event);
      } catch (error) {
        failure = { error };
        break;
      }
      lastEventId = event.id;
      handled += 1;
    }
    await tx.update(eventCursors).set({ lastEventId }).where(eq(eventCursors.service, service));
    return { handled, failure };
  });
  if (outcome.failure) throw outcome.failure.error;
  return outcome.handled;
}
