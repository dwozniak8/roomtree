import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { createPool, type Pool } from '../src/db.js';
import { migrate } from '../src/migrate.js';

/** Creates an empty database on the shared test server and returns its URL. */
export async function emptyDatabase(): Promise<string> {
  const base = inject('postgresUrl');
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

export async function migratedPool(): Promise<Pool> {
  const pool = createPool(await emptyDatabase());
  await migrate(pool);
  return pool;
}
