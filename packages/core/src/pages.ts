import { type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn, PgTable } from 'drizzle-orm/pg-core';

/** What the rows of a page can have together, in JSON. A row that is larger is a page alone. */
export const MAX_PAGE_BYTES = 1024 * 1024;

/** How many bytes a row has in JSON. The names of its columns count, so it is a bit too much. */
export const jsonSize = (row: SQL | PgTable): SQL => sql`octet_length(to_json(${row})::text)`;

/**
 * Chooses the rows of a page, so that it is limited in its size and not only in its number. Join
 * the table with `query` to load them. PostgreSQL measures one row after another until the page is
 * full, so the others are neither read nor sent.
 *
 * `candidates` is a query for the `id` and the `rank` of one row more than `limit`, if there is one.
 * `size` is the size of a row of `table`.
 */
export function fitting(
  table: PgTable & { id: AnyPgColumn },
  candidates: SQL,
  size: SQL,
  limit: number,
) {
  const query = sql`(
    with recursive list as (
      select array(select id from (${candidates}) as candidate(id, rank) order by rank) as ids
    ),
    measured(place, total) as (
      select 0, 0::bigint
      union all
      select place + 1, total + coalesce(${size}, 0)::bigint
      from measured cross join list left join ${table} on ${table.id} = ids[place + 1]
      where place < least(cardinality(ids), ${limit}::int) and total <= ${MAX_PAGE_BYTES}
    )
    select ids[place] as id, place as rank, place < cardinality(ids) as more
    from measured cross join list
    where place > 0 and (place = 1 or total <= ${MAX_PAGE_BYTES})
  ) as chosen`;
  return {
    query,
    id: sql<string>`chosen.id`,
    rank: sql<number>`chosen.rank`,
    /** Whether something follows. It counts on the last row. */
    more: sql<boolean>`chosen.more`,
  };
}
