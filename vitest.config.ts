import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    poolOptions: { forks: { execArgv: ['--expose-gc'] } },
    // Encrypted-storage tests open real libSQL files and derive keys; under a loaded machine 5 s is too short.
    // Tests that bound latency assert their own elapsed time.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
});
