import { type Pool, withTransaction } from './db.js';
import { type Migration, migrations } from './migrations/index.js';

const MIGRATION_LOCK = 7_266_001;

export interface MigrationResult {
  applied: number[];
  /** True when a newer version of Roomtree has already migrated this database. */
  schemaIsNewer: boolean;
}

export function migrate(
  pool: Pool,
  known: readonly Migration[] = migrations,
): Promise<MigrationResult> {
  return withTransaction(pool, async (tx) => {
    await tx.query('select pg_advisory_xact_lock($1)', [MIGRATION_LOCK]);
    await tx.query(`create table if not exists core_migrations (
      id integer primary key,
      name text not null,
      applied_at timestamptz not null default now()
    )`);
    const { rows } = await tx.query<{ id: number }>('select id from core_migrations');
    const done = new Set(rows.map((row) => row.id));
    const applied: number[] = [];
    for (const migration of known) {
      if (done.has(migration.id)) continue;
      await tx.query(migration.sql);
      await tx.query('insert into core_migrations (id, name) values ($1, $2)', [
        migration.id,
        migration.name,
      ]);
      applied.push(migration.id);
    }
    const newest = Math.max(0, ...known.map((migration) => migration.id));
    return { applied, schemaIsNewer: [...done].some((id) => id > newest) };
  });
}
