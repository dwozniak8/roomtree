import { defineConfig } from 'vitest/config';

// The tests share one installation, and a cold one needs a moment.
export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    expect: { poll: { timeout: 20_000 } },
  },
});
