import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { heartbeat, listServices, removeService } from '../src/services.js';
import { migratedPool } from './helpers.js';

let pool: Pool;
beforeAll(async () => {
  pool = await migratedPool();
});
afterAll(() => pool.end());

test('a silent service becomes unavailable and can be removed', async () => {
  const chat = { name: 'chat', publicUrl: 'https://chat.example.com', version: '1.0.0' };
  await heartbeat(pool, { ...chat, version: '0.9.0' });
  await heartbeat(pool, chat);
  expect(await listServices(pool)).toEqual([{ ...chat, state: 'available' }]);
  await pool.query("update services set last_seen_at = now() - interval '61 seconds'");
  expect(await listServices(pool)).toEqual([{ ...chat, state: 'unavailable' }]);
  await removeService(pool, 'chat');
  await expect(removeService(pool, 'chat')).rejects.toMatchObject({ code: 'service_not_found' });
});
