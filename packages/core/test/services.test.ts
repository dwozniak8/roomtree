import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Database } from '../src/db.js';
import { heartbeat, listServices, removeService } from '../src/services.js';
import { migratedDatabase } from './helpers.js';

let db: Database;
beforeAll(async () => {
  db = await migratedDatabase();
});
afterAll(() => db.$client.end());

test('a silent service becomes unavailable and can be removed', async () => {
  const chat = { name: 'chat', publicUrl: 'https://chat.example.com', version: '1.0.0' };
  await heartbeat(db, { ...chat, version: '0.9.0' });
  await heartbeat(db, chat);
  expect(await listServices(db)).toEqual([{ ...chat, state: 'available' }]);
  await db.$client.query("update services set last_seen_at = now() - interval '61 seconds'");
  expect(await listServices(db)).toEqual([{ ...chat, state: 'unavailable' }]);
  await removeService(db, 'chat');
  await expect(removeService(db, 'chat')).rejects.toMatchObject({ code: 'service_not_found' });
});
