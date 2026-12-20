import { expect, test, type Page } from '@playwright/test'
import path from 'node:path'

const SHOTS = process.env.SCREENSHOTS ? path.resolve(process.cwd(), '../docs/screenshots') : null
async function shot(page: Page, name: string) {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true })
}

test.describe.configure({ mode: 'serial' })

test.beforeAll(async ({ request }) => {
  const r = await request.post('/api/simulation/reset', { data: { clear_metrics: true } })
  expect(r.ok()).toBeTruthy()
  await request.patch('/api/config', { data: { rust_enabled: true, default_strategy: 'kv_aware' } })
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
