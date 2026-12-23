import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import type { Actor } from '../src/access.js';
import { createDatabase, type Database } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { createSpace, type Room } from '../src/rooms.js';
import { putUser } from '../src/users.js';

export const server: Actor = { kind: 'server' };

export function as(userId: string, space: Room): Actor {
  return { kind: 'user', userId, spaceId: space.id };
}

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

export async function migratedDatabase(): Promise<Database> {
  const db = createDatabase(await emptyDatabase());
  await migrate(db);
  return db;
}

export async function seed(db: Database, users: string[]): Promise<Room> {
  for (const id of users) await putUser(db, id, { name: id });
  return createSpace(db, { name: 'Space' });
}
