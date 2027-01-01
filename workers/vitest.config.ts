import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // The Phase 2 ledger and comparison-runner tests need real fs (atomic
    // file creation, cross-process/restart simulation) that the Workers pool
    // below does not provide. They run separately via vitest.ledger.config.ts
    // (`npm run test:ledger`).
    exclude: [
      ...configDefaults.exclude,
      'tests/gemini-quality-eval-ledger*.test.ts',
      'tests/gemini-quality-comparison-runner*.test.ts',
    ],
    pool: '@cloudflare/vitest-pool-workers',
    poolOptions: {
      workers: {
        wrangler: { configPath: './wrangler.toml' },
        miniflare: {
          compatibilityDate: '2024-08-15',
          compatibilityFlags: ['nodejs_compat'],
          d1Databases: ['DB'],
          kvNamespaces: ['CACHE'],
          // Workers AI and Vectorize cannot run locally: stand-ins let the runtime
          // start with those bindings in wrangler.toml. Tests pass their own fakes.
          workers: ['__WRANGLER_EXTERNAL_AI_WORKER', '__WRANGLER_EXTERNAL_VECTORIZE_WORKERARTICLE_INDEX'].map((name) => ({
            name,
            modules: true,
            script: 'export default function () { return {}; }',
          })),
        },
      },
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      exclude: ['node_modules/', 'dist/', 'tests/setup.ts'],
    },
  },
});
