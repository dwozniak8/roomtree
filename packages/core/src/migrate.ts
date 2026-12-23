import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { migrate as runMigrations } from 'drizzle-orm/node-postgres/migrator';
import type { Database, Db } from './db.js';

const coreMigrations = fileURLToPath(new URL('../drizzle', import.meta.url));

/**
 * Run it as one deliberate deployment step. Services must not call it when they start.
 * A service with its own database passes the folder of its own migrations.
 */
export async function migrate(db: Database, migrationsFolder = coreMigrations): Promise<void> {
  await runMigrations(db, { migrationsFolder });
}

/**
 * - `outdated`: migrations are missing, so a service must not start
 * - `current`: the schema matches this version
 * - `newer`: a later version has migrated the database, which this version still supports
 */
export type SchemaState = 'outdated' | 'current' | 'newer';

/** Lets a service check the schema when it starts, without changing it. */
export async function getSchemaState(
  db: Db,
  migrationsFolder = coreMigrations,
): Promise<SchemaState> {
  const table = await db.execute<{ found: boolean }>(
    sql`select to_regclass('drizzle.__drizzle_migrations') is not null as found`,
  );
  if (!table.rows[0]?.found) return 'outdated';
  const { rows } = await db.execute<{ latest: string | null }>(
    sql`select max(created_at) as latest from drizzle.__drizzle_migrations`,
  );
  const applied = Number(rows[0]?.latest ?? 0);
  const expected = readMigrationFiles({ migrationsFolder }).at(-1)?.folderMillis ?? 0;
  if (applied < expected) return 'outdated';
  return applied > expected ? 'newer' : 'current';
}
