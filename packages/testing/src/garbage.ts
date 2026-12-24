import { setTimeout as sleep } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';

/** Collects everything that nobody holds any more, as Node.js does sooner or later. */
export async function collectGarbage(): Promise<void> {
  v8.setFlagsFromString('--expose-gc');
  const collect = vm.runInNewContext('gc') as () => void;
  // Some things can only be collected after others are gone.
  for (let round = 0; round < 3; round++) {
    collect();
    await sleep(20);
  }
}
