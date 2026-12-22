import { expect, test as base, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test'
import path from 'node:path'

/**
 * Runs against a live stack. Against an authenticated deployment, pass the
 * tokens through the environment (never hard-code them):
 *   E2E_ADMIN_TOKEN=... E2E_API_TOKEN=... npm run e2e
 * Without them the suite expects open local-development mode.
 */
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8000'
const ADMIN = process.env.E2E_ADMIN_TOKEN
const VIEWER = process.env.E2E_API_TOKEN
const newApi = (token?: string) =>
  pwRequest.newContext({ baseURL: BASE, extraHTTPHeaders: token ? { Authorization: `Bearer ${token}` } : {} })

const test = base.extend<{ request: APIRequestContext }>({
  // API calls made by the tests themselves use the admin token (if any)
  // (`provide`, not Playwright's usual `use`: the linter's React-hooks rule misreads `use(...)` as React's hook)
  request: async ({}, provide) => {
    const ctx = await newApi(ADMIN)
    await provide(ctx)
    await ctx.dispose()
  },
  // the browser signs in the way a user would: token in this tab's sessionStorage
  page: async ({ page }, provide) => {
    if (ADMIN) await page.addInitScript((t) => sessionStorage.setItem('kvroute.token', t), ADMIN)
    await provide(page)
  },
})

const SHOTS = process.env.SCREENSHOTS ? path.resolve(process.cwd(), '../docs/screenshots') : null
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true })
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async () => {
  const request = await newApi(ADMIN)
  // Status + body in the message: a proxy 502 must be distinguishable from a 401/403.
  const r = await request.post('/api/simulation/reset', { data: { clear_metrics: true } })
  expect(r.status(), `POST /api/simulation/reset: ${await r.text()}`).toBe(200)
  const c = await request.patch('/api/config', { data: { rust_enabled: true, default_strategy: 'kv_aware' } })
  expect(c.status(), `PATCH /api/config: ${await c.text()}`).toBe(200)
  await request.dispose()
})

test('1-2. application starts and backend is healthy', async ({ page, request }) => {
  const h = await (await request.get('/health')).json()
  expect(h.status).toBe('ok')
  expect(h.healthy_node_count).toBe(h.node_count)
  await page.goto('/')
  await expect(page).toHaveTitle(/KVRoute/)
  await expect(page.getByRole('navigation', { name: 'Primary' }).getByRole('link')).toHaveCount(8)
  for (const label of ['Inference Playground', 'Live Node Topology', 'Routing Intelligence', 'Failure Simulation Lab', 'Benchmark Laboratory', 'Request Explorer', 'System Configuration', 'System Overview']) {
    await page.getByRole('link', { name: label }).click()
    await expect(page.getByRole('heading', { level: 1, name: label })).toBeVisible()
  }
})

test('3-4. nodes are registered and the live socket connects', async ({ page }) => {
  await page.goto('/topology')
  for (const n of ['node1', 'node2', 'node3']) await expect(page.getByTestId(`topology-node-${n}`)).toBeVisible()
  await expect(page.getByTestId('connection-status')).toContainText('Live')
  await page.getByTestId('topology-node-node1').click()
  await expect(page.getByTestId('node-inspector')).toContainText('KV cache & load')
  await page.keyboard.press('Escape')
})

test('5-6. playground submits a real request and shows the routing result', async ({ page }) => {
  await page.goto('/playground')
  await page.getByRole('radio', { name: /KV-aware/ }).click()
  await page.getByRole('button', { name: 'Submit request' }).click()
  const result = page.getByTestId('playground-result')
  await expect(result).toBeVisible()
  await expect(page.getByTestId('selected-node')).toHaveText(/node\d/)
  await expect(page.getByTestId('mock-notice')).toBeVisible()
  await expect(page.getByTestId('upstream-text')).toContainText('Mock response from')
  await expect(page.getByTestId('candidate-ranking').locator('tbody tr')).toHaveCount(3)
  await expect(page.getByTestId('explanation')).toContainText('KV-aware scoring ran in')
  await expect(page.getByTestId('routing-timeline')).toContainText('Candidates scored')
  await page.waitForTimeout(600)
  await shot(page, '02-playground')
})

test('7-8. node failure is detected and the router falls back', async ({ page }) => {
  await page.goto('/failure-lab')
  const next = page.getByTestId('scenario-next')
  for (let i = 1; i <= 10; i++) {
    await next.click()
    await expect(page.getByTestId(`scenario-step-${i}`)).toHaveAttribute('data-state', 'done')
  }
  await expect(page.getByTestId('scenario-step-6')).toContainText('HTTP 503')
  await expect(page.getByTestId('scenario-step-6')).toContainText('Degraded')
  await expect(page.getByTestId('scenario-step-8')).toContainText('Fallback path')
  await expect(page.getByTestId('scenario-step-9')).toContainText('after fallback')
  await page.waitForTimeout(800)
  await shot(page, '05-failure-lab')
  await page.getByRole('button', { name: 'Restore & restart' }).click()
  await expect(page.getByTestId('scenario-step-1')).toHaveAttribute('data-state', 'next')
})

test('9. benchmark executes through the UI', async ({ page, request }) => {
  const before = (await (await request.get('/api/benchmarks')).json()).runs.filter((r: { status: string }) => r.status === 'completed').length
  await page.goto('/benchmarks')
  await expect(page.getByTestId('mock-benchmark-banner')).toBeVisible()
  await page.getByLabel('request count').fill('30')
  await page.getByLabel('concurrency').fill('6')
  await page.getByTestId('start-benchmark').click()
  await expect(page.getByTestId('benchmark-progress')).toBeVisible()
  await expect(page.getByTestId('benchmark-progress')).toBeHidden({ timeout: 60_000 })
  const runs = (await (await request.get('/api/benchmarks')).json()).runs
  expect(runs.filter((r: { status: string }) => r.status === 'completed').length).toBe(before + 1)
  expect(runs[0].results.kv_aware.total_requests).toBe(30)
  await expect(page.getByTestId('benchmark-results')).toBeVisible()
  await expect(page.getByTestId('benchmark-results').locator('tbody tr')).toHaveCount(3)
  await page.waitForTimeout(800)
  await shot(page, '06-benchmarks')
})

test('10. overview metrics update live without reload', async ({ page, request }) => {
  await page.goto('/')
  const total = page.getByTestId('metric-total-value')
  await expect(total).toHaveText(/\d/)
  const before = Number((await total.innerText()).replace(/\D/g, ''))
  await request.post('/generate', { data: { prompt: 'live update probe', routing_strategy: 'round_robin' } })
  await expect(async () => {
    const now = Number((await total.innerText()).replace(/\D/g, ''))
    expect(now).toBeGreaterThan(before)
  }).toPass({ timeout: 10_000 })
  await expect(page.getByTestId('event-feed')).toContainText('Round-robin')
  await shot(page, '01-overview')
})

test('request explorer opens a full trace; screenshots of remaining pages', async ({ page }) => {
  await page.goto('/requests')
  await expect(page.getByTestId('request-table')).toBeVisible()
  await page.getByTestId('request-table').locator('tbody tr').first().click()
  await expect(page.getByTestId('trace-drawer')).toContainText('Execution timeline')
  await page.waitForTimeout(600)
  await shot(page, '07-request-trace')
  await page.keyboard.press('Escape')

  await page.goto('/routing')
  await expect(page.getByTestId('would-select')).toHaveText(/node\d/)
  await page.waitForTimeout(600)
  await shot(page, '04-routing-intelligence')

  await page.goto('/topology')
  await page.getByRole('button', { name: 'Send a request' }).click()
  await page.waitForTimeout(500)
  await shot(page, '03-topology')

  await page.goto('/settings')
  await expect(page.getByText('Use Rust for KV-aware scoring')).toBeVisible()
  await shot(page, '08-settings')
})

test('auth: sign-in required, viewer cannot run admin actions, sign-out', async ({ browser, request }) => {
  test.skip(!ADMIN || !VIEWER, 'needs E2E_ADMIN_TOKEN and E2E_API_TOKEN against a stack with authentication enabled')
  const anon = await newApi()
  expect((await anon.get('/api/overview')).status()).toBe(401)
  expect((await anon.get('/api/requests')).status()).toBe(401)
  expect((await anon.post('/api/simulation/reset', { data: {} })).status()).toBe(401)
  expect(await (await anon.get('/health')).json()).toEqual({ status: 'ok', auth: 'required' })
  await anon.dispose()

  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1480, height: 940 } })
  const p = await ctx.newPage()
  await p.goto('/')
  await expect(p.getByTestId('signin-form')).toBeVisible()
  await expect(p.getByTestId('metric-total-value')).toHaveCount(0)
  await shot(p, '00-sign-in')
  await p.getByTestId('signin-token').fill('wrong-token-wrong-token')
  await p.getByRole('button', { name: 'Sign in' }).click()
  await expect(p.getByTestId('signin-error')).toBeVisible()
  await p.getByTestId('signin-token').fill(VIEWER!)
  await p.getByRole('button', { name: 'Sign in' }).click()
  await expect(p.getByTestId('metric-total-value')).toHaveText(/\d/)
  await expect(p.getByTestId('connection-status')).toContainText('Live') // ticketed WebSocket handshake
  await p.goto('/failure-lab')
  await p.getByRole('button', { name: /Disable \(hard down\)/ }).first().click()
  await expect(p.getByText('admin token required for this action').first()).toBeVisible()
  const sim = await (await request.get('/api/simulation')).json()
  expect(sim.nodes.every((n: { behaviour: { down: boolean } }) => !n.behaviour.down)).toBe(true)
  await p.goto('/settings')
  await expect(p.getByTestId('access-panel')).toContainText('viewer')
  await p.getByTestId('sign-out').click()
  await expect(p.getByTestId('signin-form')).toBeVisible()
  await ctx.close()
})

test('open local-development mode needs no sign-in and says so', async ({ page }) => {
  test.skip(!!ADMIN, 'stack has authentication enabled')
  await page.goto('/settings')
  await expect(page.getByTestId('signin-form')).toHaveCount(0)
  await expect(page.getByTestId('auth-disabled-warning')).toBeVisible()
})
