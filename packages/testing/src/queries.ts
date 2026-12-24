import type { Pool, QueryResult } from 'pg';

export interface Query {
  /** The name of the database, as given to `recordQueries`. */
  database: string;
  text: string;
  values: unknown[];
  /** How many rows PostgreSQL returned. */
  rows: number;
}

/** Records what databases are asked while `run` runs, outside of transactions. */
export async function recordQueries(
  databases: Record<string, { $client: Pool }>,
  run: () => Promise<unknown>,
): Promise<Query[]> {
  const queries: Query[] = [];
  const pools = Object.entries(databases).map(([database, { $client }]) => {
    const query = $client.query as (...parameters: unknown[]) => Promise<QueryResult>;
    const record = async (config: { text: string }, values: unknown[] = []) => {
      const result = await query.call($client, config, values);
      queries.push({ database, text: config.text, values, rows: result.rows.length });
      return result;
    };
    Object.assign($client, { query: record });
    return () => Object.assign($client, { query });
  });
  try {
    await run();
  } finally {
    for (const restore of pools) restore();
  }
  return queries;
}
