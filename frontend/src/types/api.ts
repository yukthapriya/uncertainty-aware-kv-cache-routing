export type Strategy = 'kv_aware' | 'least_loaded' | 'round_robin'
export type Scorer = 'rust' | 'python'
export type NodeStatus = 'healthy' | 'degraded' | 'unreachable' | 'stale' | 'unknown'

export interface NodeMetrics {
  kv_used_mb: number
  kv_capacity_mb: number
  active_requests: number
  kv_unit: 'mb' | 'percent'
  waiting_requests: number | null
  prefix_cache_hit_rate: number | null
}

export interface NodeStats {
  selections: number
  attempts: number
  failures: number
  failure_ratio: number | null
  last_selected_ts: number | null
  last_failure_ts: number | null
  last_failure: string | null
  health_checks: number
  health_check_failures: number
}

export interface NodeInfo {
  url: string
  name: string
  backend: 'mock' | 'vllm'
  model: string | null
  status: NodeStatus
  status_since: number
  healthy: boolean
  stale: boolean
  last_error: string | null
  last_updated_ts: number | null
  degraded_until: number | null
  metrics: NodeMetrics | null
  kv_utilization: number | null
  kv_free: number | null
  load_ratio: number | null
  stats: NodeStats
}

export interface MockBehaviour {
  down: boolean
  failure_rate: number
  kv_capacity_mb: number
  kv_used_mb_base: number
  active_requests_base: number
  jitter: boolean
  latency_min_ms: number
  latency_max_ms: number
}

export interface SimulationNodeState {
  url: string
  name: string
  reachable: boolean
  error?: string
  behaviour?: MockBehaviour
  inflight?: number
  served?: number
  failed?: number
}

export interface NodeDetail extends NodeInfo {
  config: Record<string, unknown>
  kv_history: { ts: number; kv_util: number; active_requests: number }[]
  recent_requests: RequestSummary[]
  simulation?: SimulationNodeState & { behaviour?: MockBehaviour }
}

export interface ScoreBreakdown {
  node_url: string
  free_kv_ratio: number
  cache_pressure: number
  load_ratio: number
  uncertainty: number
  stale_penalty: number
  score: number
  healthy: boolean
  stale: boolean
  prefix_affinity: number
  contributions: Record<string, number>
}

export interface ScoringInfo {
  scorer: Scorer
  rust_enabled: boolean
  rust_attempted: boolean
  rust_error: string | null
  scoring_latency_ms: number
}

export interface Attempt {
  node_url: string
  rank: number
  started_ms: number
  duration_ms: number
  ok: boolean
  status_code: number | null
  error: string | null
}

export interface TimelineEvent {
  t_ms: number
  stage: string
  detail: string
}

export interface RouterSnapshot {
  uptime_seconds: number
  requests_total: number
  requests_failed: number
  fallbacks_total: number
  selected_per_node: Record<string, number>
  avg_uncertainty: number
  avg_router_latency_ms: number
  avg_upstream_latency_ms: number
}

export interface GenerateRequest {
  prompt: string
  max_tokens?: number
  temperature?: number
  session_id?: string | null
  routing_strategy?: Strategy | null
}

export interface GenerateResponse {
  request_id: string
  selected_node: string
  tried_nodes: string[]
  uncertainty: number
  routing_scores: ScoreBreakdown[]
  router_metrics: RouterSnapshot
  upstream_response: Record<string, unknown> & { text?: string; mock?: boolean; backend?: string; model?: string }
  routing_strategy: Strategy
  scoring: ScoringInfo
  attempts: Attempt[]
  fallback: boolean
  router_latency_ms: number
  upstream_latency_ms: number
  backend: 'mock' | 'vllm'
  timeline: TimelineEvent[]
  explanation: string[]
}

export interface NodeSnapshotEntry {
  url: string
  name: string
  status: NodeStatus
  healthy: boolean
  stale: boolean
  metrics: NodeMetrics | null
  last_updated_ts: number | null
}

export interface RequestTrace {
  request_id: string
  ts: number
  status: 'success' | 'failed'
  strategy: Strategy
  source: string
  prompt: string
  prompt_preview: string
  max_tokens: number
  temperature: number
  session_id: string | null
  weights: Weights
  max_active_requests: number
  node_snapshot?: NodeSnapshotEntry[]
  uncertainty?: number
  scoring?: ScoringInfo
  routing_scores: ScoreBreakdown[]
  tried_nodes: string[]
  attempts: Attempt[]
  fallback: boolean
  selected_node: string | null
  router_latency_ms: number | null
  upstream_latency_ms: number | null
  backend?: string
  upstream_response?: GenerateResponse['upstream_response']
  timeline: TimelineEvent[]
  explanation: string[]
  error?: string
  round_robin_index?: number
}

export interface PreviewResult {
  strategy: Strategy
  uncertainty: number
  scoring: ScoringInfo
  routing_scores: ScoreBreakdown[]
  would_select: string | null
  weights: Weights
  max_active_requests: number
  node_snapshot: NodeSnapshotEntry[]
  explanation: string[]
  round_robin_index?: number
}

export interface RequestSummary {
  request_id: string
  ts: number
  status: 'success' | 'failed'
  strategy: Strategy
  scorer: Scorer | null
  selected_node: string | null
  tried_nodes: string[]
  fallback: boolean
  uncertainty: number | null
  router_latency_ms: number | null
  upstream_latency_ms: number | null
  prompt_preview: string
  session_id: string | null
  source: string
  error: string | null
}

export interface Weights {
  alpha: number
  beta: number
  gamma: number
  delta: number
  affinity: number
}

export interface RustStatus {
  enabled: boolean
  url: string | null
  status: 'up' | 'down' | 'disabled' | 'unknown'
  reachable: boolean
  last_checked_ts: number | null
  health_latency_ms: number | null
  error: string | null
  version: string | null
  uptime_seconds: number | null
  calls_ok: number
  calls_failed: number
  last_call_ts: number | null
  last_call_ms: number | null
  circuit?: 'closed' | 'open' | 'half_open'
  circuit_open_until_ts?: number | null
  consecutive_failures?: number
  skipped_calls?: number
  timeouts?: number
}

export interface TimeBucket {
  ts: number
  requests: number
  succeeded: number
  failed: number
  fallbacks: number
  avg_router_latency_ms: number | null
  avg_upstream_latency_ms: number | null
}

export interface LiveEvent<T = Record<string, unknown>> {
  seq: number
  type: string
  ts: number
  data: T
}

export interface Overview {
  generated_ts: number
  backend_mode: 'mock' | 'vllm' | 'mixed'
  simulation_enabled: boolean
  default_strategy: Strategy
  router: RouterSnapshot & {
    requests_attempted: number
    requests_succeeded: number
    success_rate: number | null
    active_requests: number
    fallback_requests: number
    latency_percentiles: { p50: number | null; p95: number | null; p99: number | null }
  }
  strategy_distribution: Partial<Record<Strategy, number>>
  scorer_distribution: Partial<Record<Scorer, number>>
  rust_fallbacks: number
  rust: RustStatus
  cluster: {
    total: number
    healthy: number
    unhealthy: number
    by_status: Partial<Record<NodeStatus, number>>
    mean_kv_utilization: number | null
    last_poll_ts: number | null
  }
  nodes: NodeInfo[]
  timeseries: TimeBucket[]
  recent_events: LiveEvent[]
  ws_clients: number
  last_event_seq: number
}

export interface Workload {
  id: string
  label: string
  description: string
  prompt_count: number
  sessions: number
}

export interface BenchmarkStrategyResult {
  strategy: Strategy
  total_requests: number
  successful_requests: number
  failed_requests: number
  fallback_requests: number
  fallback_attempts: number
  avg_latency_ms: number | null
  p50_latency_ms: number | null
  p95_latency_ms: number | null
  p99_latency_ms: number | null
  min_latency_ms: number | null
  max_latency_ms: number | null
  avg_router_latency_ms: number | null
  throughput_rps: number | null
  wall_time_s: number
  selection_distribution: Record<string, number>
  scorer_distribution: Record<string, number>
  errors: [string, number][]
}

export interface BenchmarkConfig {
  strategies: Strategy[]
  requests: number
  concurrency: number
  workload: string
  failure: { node_url: string; mode: 'failure_rate' | 'down'; failure_rate: number } | null
  isolate_strategies: boolean
  label?: string | null
}

export interface BenchmarkRun {
  run_id: string
  created_ts: number
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  backend: string
  config: BenchmarkConfig
  results: Partial<Record<Strategy, BenchmarkStrategyResult>> | null
  error: string | null
  progress?: { strategy: Strategy | null; completed: number; total: number }
}

export interface SystemConfig {
  backend_mode: string
  simulation_enabled: boolean
  admin_token_required: boolean
  auth?: {
    enabled: boolean
    api_token_configured: boolean
    admin_token_configured: boolean
    require_auth: boolean
    allowed_hosts: string[]
    max_inflight_generate: number
  }
  router: { default_strategy: Strategy; max_active_requests: number; generate_path: string }
  weights: Weights
  polling: { interval_s: number; stale_after_s: number; degrade_duration_s: number; metrics_timeout_s: number }
  timeouts: {
    forward_request_timeout_s: number
    rust_scorer_timeout_s: number
    rust_failure_threshold?: number
    rust_cooldown_s?: number
    rust_on_failure?: 'python' | 'reject'
  }
  rust_scorer: RustStatus
  uncertainty_estimator: { type?: string; params?: Record<string, number> }
  nodes: { name: string; url: string; backend: string; model: string | null }[]
  storage: { engine: string; path: string }
  benchmark: Record<string, unknown>
  websocket: { path: string; clients: number }
}
