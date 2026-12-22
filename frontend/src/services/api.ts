import type {
  BenchmarkConfig,
  BenchmarkRun,
  GenerateRequest,
  GenerateResponse,
  LiveEvent,
  NodeDetail,
  NodeInfo,
  Overview,
  PreviewResult,
  RequestSummary,
  RequestTrace,
  RustStatus,
  SimulationNodeState,
  SystemConfig,
  Weights,
  Workload,
  MockBehaviour,
} from '../types/api'

export class ApiError extends Error {
  status: number
  requestId?: string
  body: unknown
  constructor(status: number, message: string, body: unknown, requestId?: string) {
    super(message)
    this.status = status
    this.body = body
    this.requestId = requestId
  }
}

const BASE = (import.meta.env.VITE_API_BASE as string | undefined) ?? ''
/**
 * The access token (API or admin) lives in sessionStorage: it is scoped to this
 * tab, cleared when the tab closes, and never written to localStorage, cookies
 * or URLs. The router never sends a token to the browser.
 */
const TOKEN_KEY = 'kvroute.token'
export const UNAUTHORIZED_EVENT = 'kvroute:unauthorized'

export function getToken(): string | null {
  try {
    return sessionStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}
export function setToken(token: string | null) {
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token)
    else sessionStorage.removeItem(TOKEN_KEY)
    sessionStorage.removeItem('kvroute.adminToken') // legacy key
  } catch {
    /* storage unavailable */
  }
}

function describe(body: unknown, fallback: string): { message: string; requestId?: string } {
  if (body && typeof body === 'object' && 'detail' in body) {
    const d = (body as { detail: unknown }).detail
    if (typeof d === 'string') return { message: d }
    if (Array.isArray(d)) {
      const first = d[0] as { loc?: unknown[]; msg?: string } | undefined
      return { message: first ? `${(first.loc ?? []).slice(1).join('.')}: ${first.msg}` : fallback }
    }
    if (d && typeof d === 'object') {
      const o = d as { message?: string; request_id?: string }
      return { message: o.message ?? fallback, requestId: o.request_id }
    }
  }
  return { message: fallback }
}

export async function request<T>(path: string, init: RequestInit & { json?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.json !== undefined) headers.set('content-type', 'application/json')
  const token = getToken()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  let res: Response
  try {
    res = await fetch(BASE + path, {
      ...init,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    })
  } catch (e) {
    throw new ApiError(0, 'Router unreachable — is the backend running?', e)
  }
  const text = await res.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  if (!res.ok) {
    const { message, requestId } = describe(body, `HTTP ${res.status}`)
    if (res.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT))
    throw new ApiError(res.status, message, body, requestId)
  }
  return body as T
}

export interface AuthSession {
  auth_enabled: boolean
  authenticated: boolean
  role: 'viewer' | 'admin' | null
}

export const api = {
  session: () => request<AuthSession>('/api/auth/session'),
  wsTicket: () => request<{ ticket: string; expires_in_s: number }>('/api/auth/ws-ticket', { method: 'POST' }),
  overview: (signal?: AbortSignal) => request<Overview>('/api/overview', { signal }),
  nodes: () => request<{ nodes: NodeInfo[]; last_poll_ts: number | null }>('/api/nodes'),
  node: (id: string) => request<NodeDetail>(`/api/nodes/${encodeURIComponent(id)}`),
  generate: (body: GenerateRequest) =>
    request<GenerateResponse>('/generate', { method: 'POST', json: body, headers: { 'X-KVRoute-Source': 'playground' } }),
  generateAs: (body: GenerateRequest, source: string) =>
    request<GenerateResponse>('/generate', { method: 'POST', json: body, headers: { 'X-KVRoute-Source': source } }),
  preview: (body: GenerateRequest) => request<PreviewResult>('/api/routing/preview', { method: 'POST', json: body }),
  decisions: (limit = 20) =>
    request<{ decisions: (RequestSummary & Pick<RequestTrace, 'routing_scores' | 'scoring' | 'attempts' | 'explanation' | 'weights' | 'round_robin_index'>)[] }>(
      `/api/routing/decisions?limit=${limit}`,
    ),
  requests: (params: Record<string, string | number | undefined>) => {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v))
    return request<{ items: RequestSummary[]; total: number; limit: number; offset: number }>(`/api/requests?${q}`)
  },
  requestTrace: (id: string) => request<RequestTrace>(`/api/requests/${encodeURIComponent(id)}`),
  events: (after = 0) => request<{ events: LiveEvent[]; last_seq: number }>(`/api/events?after=${after}`),
  rustHealth: () => request<RustStatus>('/api/rust/health'),
  config: () => request<SystemConfig>('/api/config'),
  patchConfig: (patch: Partial<{
    default_strategy: string
    rust_enabled: boolean
    weights: Weights
    polling_interval_s: number
    stale_after_s: number
    degrade_duration_s: number
    forward_timeout_s: number
    max_active_requests: number
  }>) => request<SystemConfig>('/api/config', { method: 'PATCH', json: patch }),
  simulation: () => request<{ enabled: boolean; backend_mode: string; nodes: SimulationNodeState[] }>('/api/simulation'),
  patchNode: (id: string, patch: Partial<MockBehaviour> & { refresh?: boolean }) =>
    request<SimulationNodeState>(`/api/simulation/nodes/${id}`, { method: 'PATCH', json: patch }),
  disableNode: (id: string, refresh = true) =>
    request(`/api/simulation/nodes/${id}/disable?refresh=${refresh}`, { method: 'POST' }),
  restoreNode: (id: string) => request(`/api/simulation/nodes/${id}/restore`, { method: 'POST' }),
  injectFailure: (id: string, failure_rate: number) =>
    request(`/api/simulation/nodes/${id}/inject-failure`, { method: 'POST', json: { failure_rate } }),
  resetSimulation: (clear_metrics = false) =>
    request<{ nodes: { url: string; ok: boolean }[] }>('/api/simulation/reset', { method: 'POST', json: { clear_metrics } }),
  burst: (body: { count: number; concurrency: number; routing_strategy?: string | null; prompt?: string }) =>
    request<{
      burst_id: string
      count: number
      succeeded: number
      failed: number
      fallbacks: number
      selection_distribution: Record<string, number>
      wall_time_ms: number
    }>('/api/simulation/burst', { method: 'POST', json: body }),
  workloads: () =>
    request<{ workloads: Workload[]; limits: { max_requests: number; max_concurrency: number }; backend: string; failure_injection_available: boolean }>(
      '/api/benchmarks/workloads',
    ),
  startBenchmark: (cfg: BenchmarkConfig) => request<BenchmarkRun>('/api/benchmarks', { method: 'POST', json: cfg }),
  benchmarks: () => request<{ runs: BenchmarkRun[]; current: BenchmarkRun | null }>('/api/benchmarks'),
  cancelBenchmark: () => request<{ cancelled: boolean }>('/api/benchmarks/cancel', { method: 'POST' }),
}
