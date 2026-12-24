import { type SQL, sql } from 'drizzle-orm';
import type { Transaction } from './rooms.js';
import { files, now, objects, spaceUsage } from './schema.js';

/**
 * Deletes files for good: gives back their space, and leaves their objects to the cleanup. Returns
 * how many files there were.
 */
export async function removeFiles(tx: Transaction, condition: SQL): Promise<number> {
  // The arrays stay text, because nothing here has to read them.
  const { rows } = await tx.execute<{
    space_id: string;
    size: string;
    count: number;
    object_ids: string | null;
  }>(sql`
    with gone as (
      delete from ${files} where ${condition} returning space_id, size, object_id
    )
    select space_id, sum(size)::text as size, count(*)::int as count,
      (array_agg(object_id) filter (where object_id is not null))::text as object_ids
    from gone group by space_id`);
  // Not in the statement above, which sees the objects as they were when it started. An upload that
  // ended since then has given a newer one to its file.
  for (const { object_ids: ids } of rows) {
    if (ids === null) continue;
    await tx.execute(
      sql`update ${objects} set delete_after = ${now} where id = any(${ids}::uuid[])`,
    );
  }
  // At the end, because every new file of the space waits for this row.
  for (const { space_id: space, size } of rows) {
    await tx.execute(sql`
      update ${spaceUsage} set used_bytes = used_bytes - ${size}::bigint where space_id = ${space}`);
  }
  return rows.reduce((sum, { count }) => sum + count, 0);
}
