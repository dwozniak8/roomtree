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

test('a key with its own numbers has a line of its own, and takes nothing from the other', async () => {
  const special = { backend: { perKey: 2, queue: 2 } };
  const places = createPlaces({ atOnce: 3, perKey: 1, queue: 4, waitMs: 60_000, special });
  const outcomes: string[] = [];
  const take = async (key: string) => {
    const place = await places.take(key).catch(({ code }) => void outcomes.push(`${key} ${code}`));
    if (place) outcomes.push(key);
    return place;
  };
  const refused = (name: string) =>
    outcomes.filter((one) => one.startsWith(name) && one.endsWith('service_unavailable')).length;
  // Twice, because nothing of the first round may stay.
  for (const round of ['first', 'second']) {
    outcomes.length = 0;
    // Three have places and four wait. The next one is refused, but the backend still can wait.
    const people = Array.from({ length: 8 }, (_, n) => take(`${round}${n}`));
    const backend = Array.from({ length: 5 }, () => take('backend'));
    await sleep(20);
    expect([refused(round), refused('backend')]).toEqual([1, 1]);
    for (const place of [...people, ...backend]) (await place)?.release();
    await sleep(20);
  }
});
