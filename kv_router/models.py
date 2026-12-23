from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


RoutingStrategy = Literal["kv_aware", "least_loaded", "round_robin"]
BackendKind = Literal["mock", "vllm"]
ScorerKind = Literal["rust", "python"]


class GenerateRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=32_000)
    max_tokens: int = Field(default=64, ge=1, le=8192)
    temperature: float = Field(default=0.8, ge=0.0, le=2.0)
    stream: bool = False
    session_id: str | None = Field(default=None, max_length=256)
    # None -> the router's configured default strategy (kv_aware unless changed).
    routing_strategy: RoutingStrategy | None = None


class NodeMetrics(BaseModel):
    kv_used_mb: int
    kv_capacity_mb: int
    active_requests: int
    # "mb" for the mock backend. vLLM only exposes a usage fraction, which is
    # mapped onto a 0..100 scale and reported with unit "percent".
    kv_unit: Literal["mb", "percent"] = "mb"
    waiting_requests: int | None = None
    prefix_cache_hit_rate: float | None = None


class NodeState(BaseModel):
    url: str
    metrics: NodeMetrics | None = None
    last_updated_ts: float | None = None
    last_error: str | None = None
    healthy: bool = False
    stale: bool = True


class RoutingWeights(BaseModel):
    alpha: float = Field(default=1.0, ge=0.0, le=10.0)
    beta: float = Field(default=0.25, ge=0.0, le=10.0)
    gamma: float = Field(default=1.0, ge=0.0, le=10.0)
    delta: float = Field(default=2.0, ge=0.0, le=10.0)
    # Weight of the hash-based session/prefix affinity term. Previously a
    # hardcoded 0.5 in the Python scorer; kept at 0.5 by default.
    affinity: float = Field(default=0.5, ge=0.0, le=10.0)


class RoutingScoreBreakdown(BaseModel):
    node_url: str
    free_kv_ratio: float
    cache_pressure: float
    load_ratio: float
    uncertainty: float
    stale_penalty: float
    score: float
    healthy: bool
    stale: bool
    prefix_affinity: float = 0.0
    # Signed contribution of each term to `score` (sum == score for kv_aware).
    contributions: dict[str, float] = Field(default_factory=dict)


class RustScorerNodeInput(BaseModel):
    node_url: str
    kv_used_mb: int
    kv_capacity_mb: int
    active_requests: int
    healthy: bool
    stale: bool
    prefix_affinity: float = 0.0


class RustScorerRequest(BaseModel):
    uncertainty: float
    max_active_requests: int
    weights: RoutingWeights
    nodes: list[RustScorerNodeInput]


class RustScorerResponse(BaseModel):
    ranked_nodes: list[RoutingScoreBreakdown]


class RouterMetricsSnapshot(BaseModel):
    uptime_seconds: float
    requests_total: int
    requests_failed: int
    fallbacks_total: int
    selected_per_node: dict[str, int]
    avg_uncertainty: float
    avg_router_latency_ms: float
    avg_upstream_latency_ms: float


class AttemptRecord(BaseModel):
    node_url: str
    rank: int
    started_ms: float  # offset from request start
    duration_ms: float
    ok: bool
    status_code: int | None = None
    error: str | None = None


class ScoringInfo(BaseModel):
    scorer: ScorerKind
    rust_enabled: bool
    rust_attempted: bool
    rust_error: str | None = None
    scoring_latency_ms: float


class TimelineEvent(BaseModel):
    t_ms: float
    stage: str
    detail: str = ""


class GenerateResponse(BaseModel):
    request_id: str
    selected_node: str
    tried_nodes: list[str]
    uncertainty: float
    routing_scores: list[RoutingScoreBreakdown]
    router_metrics: RouterMetricsSnapshot
    upstream_response: dict[str, Any] = Field(default_factory=dict)
    # --- additive fields (do not break the original contract) ---
    routing_strategy: RoutingStrategy | None = None
    scoring: ScoringInfo | None = None
    attempts: list[AttemptRecord] = Field(default_factory=list)
    fallback: bool = False
    router_latency_ms: float | None = None
    upstream_latency_ms: float | None = None
    backend: BackendKind | None = None
    timeline: list[TimelineEvent] = Field(default_factory=list)
    explanation: list[str] = Field(default_factory=list)
