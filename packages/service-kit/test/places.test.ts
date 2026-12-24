import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { createPlaces } from '../src/places.js';

test.each([
  ['large messages', { atOnce: 4, queue: 20 }],
  ['small messages', { atOnce: 20, queue: 200 }],
  ['pages', { atOnce: 16, queue: 100 }],
])('one key has at most a quarter of the line for %s', async (_name, size) => {
  const places = createPlaces({ ...size, perKey: 2, waitMs: 60_000 });
  const outcomes: string[] = [];
  const take = (id: string) =>
    places.take(id).then(
      (place) => {
        outcomes.push(id);
        return place;
      },
      ({ code }) => {
        outcomes.push(`${id} ${code}`);
        return undefined;
      },
    );
  const greedy = Array.from({ length: size.atOnce + size.queue }, () => take('greedy'));
  await sleep(20);
  const count = (outcome: string) => outcomes.filter((one) => one === outcome).length;
  expect(count('greedy')).toBe(2);
  const allowed = 2 + size.queue / 4;
  expect(count('greedy service_unavailable')).toBe(greedy.length - allowed);
  const other = await take('other');
  expect(count('other')).toBe(1);
  other?.release();
  // Everyone in the line gets a turn, and then the key can use it again.
  for (const place of greedy) (await place)?.release();
  expect(count('greedy')).toBe(allowed);
  await sleep(20);
  (await take('greedy'))?.release();
  expect(count('greedy')).toBe(allowed + 1);
});
