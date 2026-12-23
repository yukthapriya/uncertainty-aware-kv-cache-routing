import { defineConfig } from '@playwright/test'

/**
 * E2E tests run against a live stack (router + Rust scorer + mock nodes) that
 * serves the built frontend. Start it first:
 *   (cd frontend && npm run build) && scripts/run_local.sh      # or: docker compose up --build
 * then: cd frontend && npm run e2e
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:8000',
    viewport: { width: 1480, height: 940 },
    trace: 'retain-on-failure',
  },
})
