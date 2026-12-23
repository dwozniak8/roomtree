import { afterAll, beforeAll, expect, test } from 'vitest';
import type { Database } from '../src/db.js';
import { deleteUser, getUser, putUser } from '../src/users.js';
import { migratedDatabase } from './helpers.js';

let db: Database;
beforeAll(async () => {
  db = await migratedDatabase();
});
afterAll(() => db.$client.end());

test('creates and replaces a user', async () => {
  await putUser(db, 'anna', { name: 'Anna', email: 'anna@example.com' });
  await putUser(db, 'anna', { name: 'Anna K', disabled: true });
  expect(await getUser(db, 'anna')).toEqual({
    id: 'anna',
    name: 'Anna K',
    email: null,
    avatarUrl: null,
    disabled: true,
  });
});

test('only an explicit `disabled` blocks or unblocks a user', async () => {
  await putUser(db, 'eve', { name: 'Eve', disabled: true });
  expect(await putUser(db, 'eve', { name: 'Eve K' })).toMatchObject({
    name: 'Eve K',
    disabled: true,
  });
  expect(await putUser(db, 'eve', { name: 'Eve K', disabled: false })).toMatchObject({
    disabled: false,
  });
  expect(await putUser(db, 'eve', { name: 'Eve' })).toMatchObject({ disabled: false });
});

test('deleting erases personal data, keeps the ID and can be undone', async () => {
  await putUser(db, 'ben', { name: 'Ben', email: 'ben@example.com' });
  await deleteUser(db, 'ben');
  await expect(getUser(db, 'ben')).rejects.toMatchObject({ code: 'user_not_found' });
  await expect(deleteUser(db, 'ben')).rejects.toMatchObject({ code: 'user_not_found' });
  const { rows } = await db.$client.query("select name, email from users where id = 'ben'");
  expect(rows).toEqual([{ name: '', email: null }]);
  const events = await db.$client.query("select payload from events where type = 'user.deleted'");
  expect(events.rows).toEqual([{ payload: { userId: 'ben' } }]);
  await putUser(db, 'ben', { name: 'Ben again' });
  expect((await getUser(db, 'ben')).name).toBe('Ben again');
});
