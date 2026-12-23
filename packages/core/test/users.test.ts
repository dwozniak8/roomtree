import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Pool } from '../src/db.js';
import { deleteUser, getUser, putUser } from '../src/users.js';
import { migratedPool } from './helpers.js';

let pool: Pool;
beforeAll(async () => {
  pool = await migratedPool();
});
afterAll(() => pool.end());

test('creates and replaces a user', async () => {
  await putUser(pool, 'anna', { name: 'Anna', email: 'anna@example.com' });
  await putUser(pool, 'anna', { name: 'Anna K', disabled: true });
  expect(await getUser(pool, 'anna')).toEqual({
    id: 'anna',
    name: 'Anna K',
    email: null,
    avatarUrl: null,
    disabled: true,
  });
});

test('deleting erases personal data, keeps the ID and can be undone', async () => {
  await putUser(pool, 'ben', { name: 'Ben', email: 'ben@example.com' });
  await deleteUser(pool, 'ben');
  await expect(getUser(pool, 'ben')).rejects.toMatchObject({ code: 'user_not_found' });
  await expect(deleteUser(pool, 'ben')).rejects.toMatchObject({ code: 'user_not_found' });
  const { rows } = await pool.query("select name, email from users where id = 'ben'");
  expect(rows).toEqual([{ name: '', email: null }]);
  const events = await pool.query("select payload from events where type = 'user.deleted'");
  expect(events.rows).toEqual([{ payload: { userId: 'ben' } }]);
  await putUser(pool, 'ben', { name: 'Ben again' });
  expect((await getUser(pool, 'ben')).name).toBe('Ben again');
});
