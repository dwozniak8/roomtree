import { type Db, type Pool, withTransaction } from './db.js';

const EVENT_LOCK = 7_266_002;

export type CoreEvent =
  | { id: string; type: 'room.deleted'; payload: { roomId: string; spaceId: string } }
  | { id: string; type: 'user.deleted'; payload: { userId: string } };

/**
 * Makes event IDs follow commit order, so a cursor cannot skip an event.
 * Call it inside a transaction, right before inserting events.
 */
export async function lockEvents(tx: Db): Promise<void> {
  await tx.query('select pg_advisory_xact_lock($1)', [EVENT_LOCK]);
}

/** A new service starts from the latest event: it has no older data to clean up. */
export async function registerConsumer(db: Db, service: string): Promise<void> {
  await db.query(
    `insert into event_cursors (service, last_event_id)
     select $1, coalesce(max(id), 0) from events
     on conflict (service) do nothing`,
    [service],
  );
}

/**
 * Handles the next batch in order and returns how many events were handled.
 * Delivery is at least once, so `handle` must be idempotent. When it throws,
 * earlier progress is kept and the failed event is retried on the next call.
 * Returns 0 when another replica is already working.
 */
export async function consumeEvents(
  pool: Pool,
  service: string,
  handle: (event: CoreEvent) => Promise<void>,
  batchSize = 100,
): Promise<number> {
  const outcome = await withTransaction(pool, async (tx) => {
    const cursor = await tx.query<{ last_event_id: string }>(
      'select last_event_id from event_cursors where service = $1 for update skip locked',
      [service],
    );
    const start = cursor.rows[0]?.last_event_id;
    if (start === undefined) return { handled: 0 };
    const { rows } = await tx.query<CoreEvent>(
      'select id, type, payload from events where id > $1 order by id limit $2',
      [start, batchSize],
    );
    let handled = 0;
    let last = start;
    let failure: { error: unknown } | undefined;
    for (const event of rows) {
      try {
        await handle(event);
      } catch (error) {
        failure = { error };
        break;
      }
      last = event.id;
      handled += 1;
    }
    await tx.query('update event_cursors set last_event_id = $2 where service = $1', [
      service,
      last,
    ]);
    return { handled, failure };
  });
  if (outcome.failure) throw outcome.failure.error;
  return outcome.handled;
}
