import type { Db } from '@roomtree/core';
import { type SQL, sql } from 'drizzle-orm';
import { files, now, objects, spaceUsage } from './schema.js';

/**
 * Deletes files for good: gives back their space, and leaves their objects to the cleanup. Returns
 * how many files there were.
 */
export async function removeFiles(db: Db, condition: SQL): Promise<number> {
  const { rows } = await db.execute<{ count: number }>(sql`
    with gone as (
      delete from ${files} where ${condition} returning space_id, size, object_id
    ), freed as (
      update ${spaceUsage} set used_bytes = used_bytes - total
      from (select space_id as space, sum(size)::bigint as total from gone group by space_id) sums
      where space_id = space
    ), unused as (
      update ${objects} set delete_after = ${now} where id in (select object_id from gone)
    )
    select count(*)::int as count from gone`);
  return rows[0]?.count ?? 0;
}
