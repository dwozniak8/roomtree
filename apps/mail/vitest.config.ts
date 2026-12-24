import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: [
      '@roomtree/testing/global-setup',
      '@roomtree/testing/mail-setup',
      '@roomtree/testing/storage-setup',
    ],
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
