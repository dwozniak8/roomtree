import type { Db } from '@roomtree/core';
import { sql } from 'drizzle-orm';

/**
 * Rooms and people live in the core database, which can delete them at any moment. Who writes one
 * of their IDs here takes a `share` lock, then checks in core that it can be used, and keeps the
 * lock until the end of the transaction. The cleanup takes an `update` lock, so it waits for such
 * writes and finds what they wrote. A write that comes later finds nothing in core.
 *
 * Lock a room before a person, and both before a row.
 */
export async function lock(
  tx: Db,
  kind: 'room' | 'person',
  id: string,
  mode: 'share' | 'update',
): Promise<void> {
  const take = mode === 'share' ? sql`pg_advisory_xact_lock_shared` : sql`pg_advisory_xact_lock`;
  // IDs that happen to have the same hash only wait for each other.
  await tx.execute(sql`select ${take}(hashtextextended(${`${kind} ${id}`}, 0))`);
}
