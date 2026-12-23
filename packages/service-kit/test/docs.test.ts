import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { ERRORS } from '../src/errors.js';

test('the error reference describes every error with its status', () => {
  const page = readFileSync(new URL('../../../docs/errors.md', import.meta.url), 'utf8');
  const described = [...page.matchAll(/^## (\w+)\n\nStatus (\d+)\./gm)].map(([, code, status]) => [
    code,
    Number(status),
  ]);
  const expected = Object.entries(ERRORS).map(([code, { status }]) => [code, status]);
  expect(described).toEqual(expected.sort());
});
