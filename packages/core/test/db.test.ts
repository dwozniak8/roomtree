import { emptyDatabase } from '@roomtree/testing';
import { expect, test } from 'vitest';
import { createDatabase } from '../src/db.js';

test('a transaction that cannot start returns its connection to the pool', async () => {
  const db = createDatabase(await emptyDatabase());
  // PostgreSQL rejects this `begin`, as it would fail on a connection lost during a failover.
  const config = { isolationLevel: 'nonsense' as never };
  for (let attempt = 0; attempt <= db.$client.options.max; attempt += 1) {
    await expect(db.transaction(async () => {}, config)).rejects.toThrow('begin');
  }
  await expect(db.execute('select 1')).resolves.toMatchObject({ rowCount: 1 });
  await expect(db.transaction(async () => 'done')).resolves.toBe('done');
  await db.$client.end();
});
