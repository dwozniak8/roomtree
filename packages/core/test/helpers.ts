import { emptyDatabase } from '@roomtree/testing';
import type { Actor } from '../src/access.js';
import { createDatabase, type Database } from '../src/db.js';
import { migrate } from '../src/migrate.js';
import { createSpace, type Room } from '../src/rooms.js';
import { putUser } from '../src/users.js';

export const server: Actor = { kind: 'server' };

export function as(userId: string, space: Room): Extract<Actor, { kind: 'user' }> {
  return { kind: 'user', userId, spaceId: space.id };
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
