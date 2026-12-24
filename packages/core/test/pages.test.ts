import { emptyDatabase } from '@roomtree/testing';
import { eq, sql } from 'drizzle-orm';
import { pgTable, text, uuid } from 'drizzle-orm/pg-core';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { createDatabase, type Database } from '../src/db.js';
import { fitting, jsonSize, MAX_PAGE_BYTES } from '../src/pages.js';

const things = pgTable('things', { id: uuid().primaryKey(), text: text().notNull() });

let db: Database;
beforeAll(async () => {
  db = createDatabase(await emptyDatabase());
  await db.execute(sql`create table things (id uuid primary key, text text not null)`);
});
afterAll(() => db.$client.end());

const UNREAD = 'x'.repeat(7);
const idOf = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** Stores texts of these sizes and loads a page of them. Gives their numbers. */
async function page(sizes: number[], limit: number) {
  await db.execute(sql`truncate things`);
  if (sizes.length) {
    await db
      .insert(things)
      .values(sizes.map((size, n) => ({ id: idOf(n), text: 'x'.repeat(size) })));
  }
  const candidates = sql`select id, row_number() over (order by id) from things
    order by id limit ${limit + 1}`;
  // Fails for a row that should not be measured any more.
  const size = sql`${jsonSize(things)} / case ${things.text} when ${UNREAD} then 0 else 1 end`;
  const chosen = fitting(things, candidates, size, limit);
  const rows = await db
    .select({ id: things.id, more: chosen.more })
    .from(things)
    .innerJoin(chosen.query, eq(chosen.id, things.id))
    .orderBy(chosen.rank);
  return { found: rows.map(({ id }) => Number(id.slice(-12))), more: rows.at(-1)?.more ?? false };
}

test('a page has as many rows as were asked for when they are small', async () => {
  expect(await page([], 2)).toEqual({ found: [], more: false });
  expect(await page([1, 1], 2)).toEqual({ found: [0, 1], more: false });
  expect(await page([1, 1, 1], 2)).toEqual({ found: [0, 1], more: true });
});

test('a page ends before the row that does not fit, and is never empty', async () => {
  const third = Math.floor(MAX_PAGE_BYTES / 3) - 100;
  expect(await page([third, third, third], 5)).toEqual({ found: [0, 1, 2], more: false });
  expect(await page([third, third, third + 1000, 1], 5)).toEqual({ found: [0, 1], more: true });
  const tooLarge = MAX_PAGE_BYTES + 1;
  expect(await page([tooLarge, UNREAD.length], 5)).toEqual({ found: [0], more: true });
  expect(await page([1, tooLarge, UNREAD.length], 5)).toEqual({ found: [0], more: true });
  expect(await page([1, tooLarge], 1)).toEqual({ found: [0], more: true });
});
