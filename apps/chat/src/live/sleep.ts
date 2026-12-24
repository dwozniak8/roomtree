import { setTimeout } from 'node:timers/promises';

/** Waits, but not after the signal. */
export async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  await setTimeout(ms, undefined, { signal }).catch(() => {});
}
