import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.spec.ts'],
    // Each spec boots its own query-server instance, so give them room and
    // keep them serialised to avoid competing for CPU during the first build.
    testTimeout: 120_000,
    hookTimeout: 180_000,
    fileParallelism: false,
    reporters: 'verbose',
  },
});
