import { render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { AuthGate } from '../components/AuthGate'
import { ToastProvider } from '../components/Toast'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Shell } from '../App'
import { CandidateRanking } from '../components/CandidateRanking'
import { NodeInspector } from '../components/NodeInspector'
import { ApiError, api } from '../services/api'
import { LiveSocket } from '../services/websocket'
import Benchmarks from '../pages/Benchmarks'
import FailureLab from '../pages/FailureLab'
import Overview from '../pages/Overview'
import Playground from '../pages/Playground'
import type { LiveEvent } from '../types/api'
import { generateResponse, node, overview } from './fixtures'
import { mockFetch, renderWithProviders } from './utils'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('navigation', () => {
  it('renders all eight sections and navigates between them', async () => {
    mockFetch({ '/api/overview': overview(), '/api/config': {}, '/api/simulation': { enabled: true, backend_mode: 'mock', nodes: [] }, '/api/benchmarks': { runs: [], current: null }, '/api/benchmarks/workloads': { workloads: [], limits: { max_requests: 500, max_concurrency: 32 }, backend: 'mock', failure_injection_available: true }, '/api/requests': { items: [], total: 0, limit: 25, offset: 0 }, '/api/routing/decisions': { decisions: [] }, 'POST /api/routing/preview': new Response('{}', { status: 500 }) })
    renderWithProviders(<Shell />)
    const nav = screen.getByRole('navigation', { name: 'Primary' })
    const links = within(nav).getAllByRole('link')
    expect(links).toHaveLength(8)
    await userEvent.click(within(nav).getByRole('link', { name: 'Request Explorer' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Request Explorer' })).toBeInTheDocument()
    await userEvent.click(within(nav).getByRole('link', { name: 'Benchmark Laboratory' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Benchmark Laboratory' })).toBeInTheDocument()
  })
})

describe('overview dashboard', () => {
  it('shows backend metrics from /api/overview', async () => {
    mockFetch({ '/api/overview': overview() })
    renderWithProviders(<Overview />)
    expect(await screen.findByTestId('metric-total-value')).toHaveTextContent('43')
    expect(screen.getByTestId('metric-success-value')).toHaveTextContent('41')
    expect(screen.getByTestId('metric-failed-value')).toHaveTextContent('2')
    expect(screen.getByTestId('metric-fallbacks-value')).toHaveTextContent('5')
    expect(screen.getByTestId('metric-healthy-value')).toHaveTextContent('2 / 3')
    expect(screen.getAllByText('Degraded').length).toBeGreaterThan(0)
  })

  it('shows skeletons while loading', () => {
    mockFetch({ '/api/overview': () => new Promise(() => {}) })
    const { container } = renderWithProviders(<Overview />)
    expect(container.querySelectorAll('[aria-hidden="true"].relative').length).toBeGreaterThan(5)
  })

  it('shows an error state when the router is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('network') }))
    renderWithProviders(<Overview />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Router unreachable')
  })

  it('shows an honest empty state when there is no traffic', async () => {
    const o = overview()
    o.timeseries = []
    o.router.requests_attempted = 0
    mockFetch({ '/api/overview': o })
    renderWithProviders(<Overview />)
    expect(await screen.findByText('No traffic yet')).toBeInTheDocument()
  })
})

describe('api client', () => {
  it('sends JSON and the playground source header to /generate', async () => {
    const { calls } = mockFetch({ 'POST /generate': generateResponse() })
    const r = await api.generate({ prompt: 'hi', routing_strategy: 'kv_aware' })
    expect(r.selected_node).toBe('http://localhost:8102')
    const init = calls[0].init!
    expect(JSON.parse(init.body as string)).toEqual({ prompt: 'hi', routing_strategy: 'kv_aware' })
    expect(new Headers(init.headers).get('X-KVRoute-Source')).toBe('playground')
  })

  it('maps FastAPI error details into ApiError', async () => {
    mockFetch({ 'POST /generate': new Response(JSON.stringify({ detail: { message: 'No healthy nodes available for routing', request_id: 'abc' } }), { status: 503 }) })
    await expect(api.generate({ prompt: 'x' })).rejects.toMatchObject({ status: 503, message: 'No healthy nodes available for routing', requestId: 'abc' })
    mockFetch({ 'POST /generate': new Response(JSON.stringify({ detail: [{ loc: ['body', 'prompt'], msg: 'too short' }] }), { status: 422 }) })
    const err = (await api.generate({ prompt: '' }).catch((e) => e)) as ApiError
    expect(err.message).toBe('prompt: too short')
  })
})

describe('playground', () => {
  it('submits a request and renders the routing result', async () => {
    const { calls } = mockFetch({ '/api/overview': overview(), 'POST /generate': generateResponse(), '/api/requests/req-12345678': { ...generateResponse(), node_snapshot: [] } })
    renderWithProviders(<Playground />)
    await userEvent.click(screen.getByRole('radio', { name: /Round-robin/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Submit request' }))
    expect(await screen.findByTestId('playground-result')).toBeInTheDocument()
    const body = JSON.parse(calls.find((c) => c.url === '/generate')!.init!.body as string)
    expect(body.routing_strategy).toBe('round_robin')
    expect(screen.getByTestId('selected-node')).toHaveTextContent('node2')
    expect(screen.getByTestId('mock-notice')).toHaveTextContent('No language model ran')
    expect(screen.getByText('fallback ×1')).toBeInTheDocument()
    expect(screen.getByText('Scored in Rust')).toBeInTheDocument()
    expect(screen.getByTestId('explanation')).toHaveTextContent('after fallback')
  })

  it('shows an error when the router rejects the request', async () => {
    mockFetch({ '/api/overview': overview(), 'POST /generate': new Response(JSON.stringify({ detail: { message: 'No healthy nodes available for routing' } }), { status: 503 }) })
    renderWithProviders(<Playground />)
    await userEvent.click(screen.getByRole('button', { name: 'Submit request' }))
    expect((await screen.findAllByRole('alert'))[0]).toHaveTextContent('No healthy nodes')
  })
})

describe('routing results', () => {
  it('ranks candidates and marks failed attempts and the selected node', () => {
    const g = generateResponse()
    renderWithProviders(<CandidateRanking strategy="kv_aware" scores={g.routing_scores} names={{ 'http://localhost:8101': 'node1', 'http://localhost:8102': 'node2' }} selected={g.selected_node} attempts={g.attempts} />)
    const rows = screen.getByTestId('candidate-ranking').querySelectorAll('tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[0]).toHaveTextContent('1.2000')
    expect(rows[0]).toHaveTextContent('failed 503')
    expect(rows[1]).toHaveTextContent('served')
    expect(within(rows[1] as HTMLElement).getByLabelText('selected')).toBeInTheDocument()
  })
})

describe('node inspection', () => {
  it('loads node detail by name when given a URL', async () => {
    const { calls } = mockFetch({
      '/api/overview': overview(),
      '/api/nodes/node2': { ...node(2), config: { backend: 'mock' }, kv_history: [], recent_requests: [] },
    })
    renderWithProviders(<NodeInspector nodeId="http://localhost:8102" onClose={() => {}} />)
    expect(await screen.findByText('KV cache & load')).toBeInTheDocument()
    expect(calls.some((c) => c.url === '/api/nodes/node2')).toBe(true)
    expect(screen.getByText('Failed attempts').nextSibling).toHaveTextContent('1')
  })
})

describe('failure lab', () => {
  it('disables a node through the simulation API', async () => {
    const sim = { enabled: true, backend_mode: 'mock', nodes: [{ url: 'http://localhost:8101', name: 'node1', reachable: true, behaviour: { down: false, failure_rate: 0, kv_capacity_mb: 8192, kv_used_mb_base: 1200, active_requests_base: 2, jitter: true, latency_min_ms: 50, latency_max_ms: 200 }, inflight: 0, served: 1, failed: 0 }] }
    const { calls } = mockFetch({ '/api/overview': overview(), '/api/simulation': sim, 'POST /api/simulation/nodes/node1/disable': { ok: true } })
    renderWithProviders(<FailureLab />)
    await userEvent.click(await screen.findByRole('button', { name: /Disable \(hard down\)/ }))
    await waitFor(() => expect(calls.some((c) => c.url.startsWith('/api/simulation/nodes/node1/disable') && c.init?.method === 'POST')).toBe(true))
  })

  it('explains when simulation is disabled', async () => {
    mockFetch({ '/api/overview': overview(), '/api/simulation': { enabled: false, backend_mode: 'vllm', nodes: [] } })
    renderWithProviders(<FailureLab />)
    expect(await screen.findByText('Failure simulation is disabled')).toBeInTheDocument()
  })
})

describe('benchmarks', () => {
  it('displays stored benchmark results with the mock banner', async () => {
    const res = (s: string, p95: number) => ({ strategy: s, total_requests: 30, successful_requests: 29, failed_requests: 1, fallback_requests: 2, fallback_attempts: 2, avg_latency_ms: 120, p50_latency_ms: 110, p95_latency_ms: p95, p99_latency_ms: p95 + 10, min_latency_ms: 50, max_latency_ms: 300, avg_router_latency_ms: 100, throughput_rps: 40, wall_time_s: 0.75, selection_distribution: { 'http://localhost:8101': 29 }, scorer_distribution: { python: 29 }, errors: [] })
    mockFetch({
      '/api/overview': overview(),
      '/api/benchmarks/workloads': { workloads: [{ id: 'default', label: 'Original', description: 'd', prompt_count: 5, sessions: 3 }], limits: { max_requests: 500, max_concurrency: 32 }, backend: 'mock', failure_injection_available: true },
      '/api/benchmarks': { runs: [{ run_id: 'r1', created_ts: 1_700_000_000, status: 'completed', backend: 'mock', config: { strategies: ['kv_aware', 'round_robin'], requests: 30, concurrency: 4, workload: 'default', failure: null, isolate_strategies: true }, results: { kv_aware: res('kv_aware', 190), round_robin: res('round_robin', 205) }, error: null }], current: null },
    })
    renderWithProviders(<Benchmarks />)
    const results = await screen.findByTestId('benchmark-results')
    expect(within(results).getAllByRole('row')).toHaveLength(3)
    expect(results).toHaveTextContent('190.0 ms')
    expect(screen.getByTestId('mock-benchmark-banner')).toHaveTextContent('does not measure LLM inference performance')
  })
})

describe('live socket', () => {
  it('orders events, drops duplicates and reconnects with ?after=', async () => {
    vi.useFakeTimers()
    const sockets: FakeWS[] = []
    class FakeWS {
      url: string
      onopen: (() => void) | null = null
      onmessage: ((m: { data: string }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(url: string) {
        this.url = url
        sockets.push(this)
      }
      close() {
        this.onclose?.()
      }
    }
    const got: LiveEvent[] = []
    const states: string[] = []
    const s = new LiveSocket({ url: 'ws://x/ws/events', onEvent: (e) => got.push(e), onState: (st) => states.push(st), WebSocketImpl: FakeWS as unknown as typeof WebSocket })
    s.start()
    const ws = sockets[0]
    ws.onopen!()
    const send = (e: object) => ws.onmessage!({ data: JSON.stringify(e) })
    send({ type: 'hello', seq: 5, ts: 0, data: {} })
    send({ type: 'a', seq: 6, ts: 0, data: {} })
    send({ type: 'a', seq: 6, ts: 0, data: {} })
    send({ type: 'b', seq: 4, ts: 0, data: {} })
    send({ type: 'ping', seq: 6, ts: 0, data: {} })
    send({ type: 'c', seq: 7, ts: 0, data: {} })
    expect(got.map((e) => e.type)).toEqual(['hello', 'a', 'c'])
    ws.close()
    expect(states).toContain('reconnecting')
    await vi.advanceTimersByTimeAsync(1000)
    expect(sockets).toHaveLength(2)
    expect(sockets[1].url).toContain('after=7')
    // router restarted: its sequence starts again below ours
    const ws2 = sockets[1]
    ws2.onopen!()
    ws2.onmessage!({ data: JSON.stringify({ type: 'hello', seq: 2, ts: 0, data: {} }) })
    ws2.onmessage!({ data: JSON.stringify({ type: 'after-restart', seq: 3, ts: 0, data: {} }) })
    expect(got.map((e) => e.type)).toEqual(['hello', 'a', 'c', 'hello', 'after-restart'])
    s.stop()
  })
})

describe('authentication', () => {
  const GOOD = 'viewer-token-0123456789abcdef'
  const sessionRoute = (_u: string, init?: RequestInit) => {
    const auth = new Headers(init?.headers).get('Authorization')
    const ok = auth === `Bearer ${GOOD}`
    return { auth_enabled: true, authenticated: ok, role: ok ? 'viewer' : null }
  }
  afterEach(() => sessionStorage.clear())

  it('shows the sign-in screen and hides the console until a token is accepted', async () => {
    const { calls } = mockFetch({ '/api/auth/session': sessionRoute })
    render(<MemoryRouter><ToastProvider><AuthGate><div>console content</div></AuthGate></ToastProvider></MemoryRouter>)
    expect(await screen.findByTestId('signin-form')).toBeInTheDocument()
    expect(screen.queryByText('console content')).not.toBeInTheDocument()
    await userEvent.type(screen.getByTestId('signin-token'), GOOD)
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByText('console content')).toBeInTheDocument()
    expect(new Headers(calls.at(-1)!.init!.headers).get('Authorization')).toBe(`Bearer ${GOOD}`)
    expect(sessionStorage.getItem('kvroute.token')).toBe(GOOD)
    expect(localStorage.getItem('kvroute.token')).toBeNull()
  })

  it('rejects a wrong token and does not keep it', async () => {
    mockFetch({ '/api/auth/session': sessionRoute })
    render(<MemoryRouter><ToastProvider><AuthGate><div>console content</div></AuthGate></ToastProvider></MemoryRouter>)
    await userEvent.type(await screen.findByTestId('signin-token'), 'wrong-token-wrong-token')
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    expect(await screen.findByTestId('signin-error')).toHaveTextContent('Token not accepted')
    expect(sessionStorage.getItem('kvroute.token')).toBeNull()
    expect(screen.queryByText('console content')).not.toBeInTheDocument()
  })

  it('returns to the sign-in screen when the API answers 401', async () => {
    sessionStorage.setItem('kvroute.token', GOOD)
    let valid = true
    mockFetch({
      '/api/auth/session': () => ({ auth_enabled: true, authenticated: valid, role: valid ? 'viewer' : null }),
      '/api/overview': () => new Response(JSON.stringify({ detail: { message: 'authentication required' } }), { status: 401 }),
    })
    render(<MemoryRouter><ToastProvider><AuthGate><div>console content</div></AuthGate></ToastProvider></MemoryRouter>)
    expect(await screen.findByText('console content')).toBeInTheDocument()
    valid = false // token revoked server-side
    await api.overview().catch(() => {})
    expect(await screen.findByTestId('signin-form')).toBeInTheDocument()
  })

  it('renders the console directly when authentication is disabled', async () => {
    mockFetch({ '/api/auth/session': { auth_enabled: false, authenticated: true, role: 'admin' } })
    render(<MemoryRouter><ToastProvider><AuthGate><div>console content</div></AuthGate></ToastProvider></MemoryRouter>)
    expect(await screen.findByText('console content')).toBeInTheDocument()
  })

  it('LiveSocket fetches a fresh ticket for every connection attempt', async () => {
    vi.useFakeTimers()
    const urls: string[] = []
    class FakeWS {
      onopen: (() => void) | null = null
      onmessage: ((m: { data: string }) => void) | null = null
      onclose: (() => void) | null = null
      onerror: (() => void) | null = null
      constructor(url: string) {
        urls.push(url)
      }
      close() {
        this.onclose?.()
      }
    }
    let n = 0
    const getTicket = vi.fn(async () => `t${++n}`)
    const s = new LiveSocket({ url: 'ws://x/ws/events', onEvent: () => {}, onState: () => {}, getTicket, WebSocketImpl: FakeWS as unknown as typeof WebSocket })
    s.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(urls[0]).toBe('ws://x/ws/events?ticket=t1')
    ;(s as unknown as { ws: FakeWS }).ws.close()
    await vi.advanceTimersByTimeAsync(1000)
    expect(urls[1]).toBe('ws://x/ws/events?ticket=t2')
    // ticket request fails (e.g. 401): no socket is opened, it backs off and retries
    getTicket.mockRejectedValueOnce(new Error('401'))
    ;(s as unknown as { ws: FakeWS }).ws.close()
    await vi.advanceTimersByTimeAsync(1000)
    expect(urls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(3000)
    expect(urls).toHaveLength(3)
    s.stop()
  })
})
