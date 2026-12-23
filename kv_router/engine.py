"""Routing engine: candidate scoring (Rust or Python), forwarding, fallback,
request tracing and event publication.

The scoring and fallback semantics are those of the original router:
  * kv_aware     -> Rust scorer when enabled & reachable, else Python
  * least_loaded -> Python, -load_ratio - stale_penalty
  * round_robin  -> Python, rotation of the node list
  * candidates are tried in rank order, unhealthy ones skipped; a failed
    forward marks the node degraded, counts a fallback and moves on.
"""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from typing import Any

import httpx

from kv_router.backends import InferenceBackend
from kv_router.config import AppConfig
from kv_router.events import EventBus
from kv_router.explain import explain
from kv_router.metrics import RouterMetrics
from kv_router.models import (
    AttemptRecord,
    GenerateRequest,
    GenerateResponse,
    NodeState,
    RoutingScoreBreakdown,
    RoutingWeights,
    RustScorerNodeInput,
    RustScorerRequest,
    RustScorerResponse,
    ScoringInfo,
    TimelineEvent,
)
from kv_router.node_registry import NodeRegistry
from kv_router.scoring import (
    compute_prefix_affinity,
    next_round_robin_index,
    peek_round_robin_index,
    score_kv_aware,
    score_least_loaded,
    score_round_robin,
)
from kv_router.store import Store
from kv_router.uncertainty import BaseUncertaintyEstimator

logger = logging.getLogger(__name__)


class RoutingFailure(Exception):
    def __init__(self, status_code: int, message: str, request_id: str, trace: dict[str, Any]) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.message = message
        self.request_id = request_id
        self.trace = trace


class RustUnavailable(Exception):
    """Rust scoring failed and rust_scorer.on_failure is 'reject'."""


class RustScorerStatus:
    def __init__(self) -> None:
        self.status = "unknown"  # unknown | up | down | disabled
        self.last_checked_ts: float | None = None
        self.latency_ms: float | None = None
        self.error: str | None = None
        self.info: dict[str, Any] = {}
        self.calls_ok = 0
        self.calls_failed = 0
        self.last_call_ts: float | None = None
        self.last_call_ms: float | None = None
        # circuit breaker
        self.consecutive_failures = 0
        self.open_until: float | None = None  # monotonic deadline while the circuit is open
        self.open_until_ts: float | None = None  # wall-clock equivalent, for display
        self.skipped_calls = 0
        self.timeouts = 0

    def circuit(self) -> str:
        if self.open_until is None:
            return "closed"
        return "open" if time.monotonic() < self.open_until else "half_open"

    def as_dict(self, enabled: bool, url: str | None) -> dict[str, Any]:
        return {
            "enabled": enabled,
            "url": url,
            "status": "disabled" if not enabled else self.status,
            "reachable": self.status == "up",
            "last_checked_ts": self.last_checked_ts,
            "health_latency_ms": self.latency_ms,
            "error": self.error,
            "version": self.info.get("version"),
            "uptime_seconds": self.info.get("uptime_seconds"),
            "calls_ok": self.calls_ok,
            "calls_failed": self.calls_failed,
            "last_call_ts": self.last_call_ts,
            "last_call_ms": self.last_call_ms,
            "circuit": self.circuit(),
            "circuit_open_until_ts": self.open_until_ts if self.circuit() == "open" else None,
            "consecutive_failures": self.consecutive_failures,
            "skipped_calls": self.skipped_calls,
            "timeouts": self.timeouts,
        }


class RoutingEngine:
    def __init__(
        self,
        config: AppConfig,
        registry: NodeRegistry,
        metrics: RouterMetrics,
        events: EventBus,
        store: Store,
        estimator: BaseUncertaintyEstimator,
        backends: dict[str, InferenceBackend],
        client: httpx.AsyncClient,
    ) -> None:
        self.config = config
        self.registry = registry
        self.metrics = metrics
        self.events = events
        self.store = store
        self.estimator = estimator
        self.backends = backends
        self.client = client
        self.weights = RoutingWeights(**config.raw.get("scoring", {}))
        self.rust = RustScorerStatus()
        self._rust_task: asyncio.Task | None = None

    # ----- config accessors --------------------------------------------
    @property
    def raw(self) -> dict[str, Any]:
        return self.config.raw

    @property
    def max_active_requests(self) -> int:
        return int(self.raw["router"]["max_active_requests"])

    @property
    def rust_enabled(self) -> bool:
        return bool(self.raw["rust_scorer"].get("enabled")) and bool(self.raw["rust_scorer"].get("url"))

    @property
    def rust_url(self) -> str | None:
        return self.raw["rust_scorer"].get("url")

    def node_names(self) -> dict[str, str]:
        return {url: spec.name for url, spec in self.registry.specs.items()}

    # ----- Rust health monitor -----------------------------------------
    async def start(self) -> None:
        self._rust_task = asyncio.create_task(self._rust_health_loop())

    async def stop(self) -> None:
        if self._rust_task:
            self._rust_task.cancel()
            try:
                await self._rust_task
            except asyncio.CancelledError:
                pass

    async def _rust_health_loop(self) -> None:
        while True:
            try:
                await self.check_rust_health()
            except Exception:
                logger.exception("Rust health check iteration failed")
            await asyncio.sleep(float(self.raw["polling"]["interval_s"]))

    async def check_rust_health(self) -> dict[str, Any]:
        url = self.rust_url
        old = self.rust.status
        if not url:
            self.rust.status, self.rust.error = "down", "no URL configured"
        else:
            base = url.rsplit("/", 1)[0] if url.endswith("/score") else url.rstrip("/")
            started = time.perf_counter()
            try:
                t = float(self.raw["rust_scorer"].get("timeout_s", 2.0))
                try:
                    r = await asyncio.wait_for(self.client.get(f"{base}/health", timeout=t), timeout=t)
                except asyncio.TimeoutError as exc:
                    raise TimeoutError(f"health check timed out after {t:g}s") from exc
                r.raise_for_status()
                self.rust.info = r.json()
                self.rust.status, self.rust.error = "up", None
                if self.rust.open_until is not None:
                    self._close_circuit("health check succeeded")
            except Exception as exc:
                self.rust.status, self.rust.error = "down", str(exc) or exc.__class__.__name__
                self.rust.info = {}
            self.rust.latency_ms = round((time.perf_counter() - started) * 1000, 3)
        self.rust.last_checked_ts = time.time()
        if old != self.rust.status:
            self.events.publish("rust.status_changed", {"from": old, "to": self.rust.status, "error": self.rust.error})
        return self.rust.as_dict(self.rust_enabled, url)

    # ----- scoring -----------------------------------------------------
    async def _score_with_rust(
        self, uncertainty: float, states: list[NodeState], request: GenerateRequest
    ) -> list[RoutingScoreBreakdown]:
        rust_nodes = []
        for state in states:
            affinity = compute_prefix_affinity(request.prompt, request.session_id, state.url)
            if state.metrics is None:
                rust_nodes.append(
                    RustScorerNodeInput(
                        node_url=state.url, kv_used_mb=0, kv_capacity_mb=1, active_requests=9999,
                        healthy=state.healthy, stale=state.stale, prefix_affinity=affinity,
                    )
                )
            else:
                rust_nodes.append(
                    RustScorerNodeInput(
                        node_url=state.url,
                        kv_used_mb=state.metrics.kv_used_mb,
                        kv_capacity_mb=state.metrics.kv_capacity_mb,
                        active_requests=state.metrics.active_requests,
                        healthy=state.healthy,
                        stale=state.stale,
                        prefix_affinity=affinity,
                    )
                )
        payload = RustScorerRequest(
            uncertainty=uncertainty, max_active_requests=self.max_active_requests, weights=self.weights, nodes=rust_nodes
        )
        started = time.perf_counter()
        timeout_s = float(self.raw["rust_scorer"].get("timeout_s", 2.0))
        try:
            try:
                # httpx timeouts are per phase (connect/read/write); wait_for bounds
                # the whole call so a slow-dripping scorer cannot hold a request.
                response = await asyncio.wait_for(
                    self.client.post(self.rust_url, json=payload.model_dump(), timeout=timeout_s), timeout=timeout_s
                )
            except (asyncio.TimeoutError, httpx.TimeoutException) as exc:
                self.rust.timeouts += 1
                raise TimeoutError(f"Rust scorer timed out after {timeout_s:g}s") from exc
            response.raise_for_status()
            ranked = RustScorerResponse(**response.json()).ranked_nodes
            # Response validation: the scorer must rank exactly the nodes we sent.
            if sorted(r.node_url for r in ranked) != sorted(s.url for s in states):
                raise ValueError("Rust scorer returned a different node set than requested")
            healthy_by_url = {s.url: (s.healthy, s.stale) for s in states}
            for r in ranked:
                r.healthy, r.stale = healthy_by_url[r.node_url]
        except Exception as exc:
            self.rust.calls_failed += 1
            self._record_rust_failure(str(exc) or exc.__class__.__name__)
            raise
        finally:
            self.rust.last_call_ts = time.time()
            self.rust.last_call_ms = round((time.perf_counter() - started) * 1000, 3)
        self.rust.calls_ok += 1
        self.rust.consecutive_failures = 0
        if self.rust.open_until is not None:
            self._close_circuit("scoring call succeeded")
        return ranked

    # ----- Rust circuit breaker ----------------------------------------
    def _record_rust_failure(self, error: str) -> None:
        self.rust.consecutive_failures += 1
        threshold = int(self.raw["rust_scorer"].get("failure_threshold", 3))
        was_half_open = self.rust.circuit() == "half_open"
        if threshold > 0 and (self.rust.consecutive_failures >= threshold or was_half_open):
            cooldown = float(self.raw["rust_scorer"].get("cooldown_s", 10.0))
            self.rust.open_until = time.monotonic() + cooldown
            self.rust.open_until_ts = time.time() + cooldown
            logger.warning("Rust scorer circuit opened for %.1fs after %d failure(s): %s",
                           cooldown, self.rust.consecutive_failures, error)
            self.events.publish("rust.circuit_opened", {
                "consecutive_failures": self.rust.consecutive_failures, "cooldown_s": cooldown, "error": error[:300],
            })

    def _close_circuit(self, reason: str) -> None:
        self.rust.open_until = self.rust.open_until_ts = None
        self.rust.consecutive_failures = 0
        logger.info("Rust scorer circuit closed: %s", reason)
        self.events.publish("rust.circuit_closed", {"reason": reason})

    async def compute_ranked_scores(
        self, request: GenerateRequest, states: list[NodeState], strategy: str, preview: bool = False
    ) -> tuple[list[RoutingScoreBreakdown], float, ScoringInfo, dict[str, Any]]:
        started = time.perf_counter()
        uncertainty = self.estimator.estimate(request.prompt, request.temperature)
        extra: dict[str, Any] = {}

        def info(scorer: str, attempted: bool = False, error: str | None = None) -> ScoringInfo:
            return ScoringInfo(
                scorer=scorer,
                rust_enabled=self.rust_enabled,
                rust_attempted=attempted,
                rust_error=error,
                scoring_latency_ms=round((time.perf_counter() - started) * 1000, 3),
            )

        if strategy == "least_loaded":
            ranked = [score_least_loaded(s, self.max_active_requests, uncertainty) for s in states]
            ranked.sort(key=lambda s: s.score, reverse=True)
            return ranked, uncertainty, info("python"), extra

        if strategy == "round_robin":
            chosen_index = peek_round_robin_index(len(states)) if preview else next_round_robin_index(len(states))
            rotated = states[chosen_index:] + states[:chosen_index]
            ranked = []
            for i, state in enumerate(rotated):
                b = score_round_robin(node=state, ordered_nodes=rotated, chosen_index=0, uncertainty=uncertainty)
                b.score = float(len(rotated) - i)
                ranked.append(b)
            extra["round_robin_index"] = chosen_index
            return ranked, uncertainty, info("python"), extra

        rust_error = None
        attempted = False
        if self.rust_enabled:
            if self.rust.circuit() == "open":
                self.rust.skipped_calls += 1
                rust_error = "skipped: circuit open after repeated Rust scorer failures"
            else:
                attempted = True
                try:
                    ranked = await self._score_with_rust(uncertainty, states, request)
                    return ranked, uncertainty, info("rust", attempted=True), extra
                except Exception as exc:
                    rust_error = str(exc) or exc.__class__.__name__
                    logger.warning("Rust scorer unavailable: %s", rust_error)
            if self.raw["rust_scorer"].get("on_failure", "python") == "reject":
                raise RustUnavailable(rust_error)

        ranked = [
            score_kv_aware(
                node=s,
                uncertainty=uncertainty,
                weights=self.weights,
                max_active_requests=self.max_active_requests,
                prompt=request.prompt,
                session_id=request.session_id,
            )
            for s in states
        ]
        ranked.sort(key=lambda s: s.score, reverse=True)
        return ranked, uncertainty, info("python", attempted=attempted, error=rust_error), extra

    # ----- request path ------------------------------------------------
    def _node_snapshot(self, states: list[NodeState]) -> list[dict[str, Any]]:
        return [
            {
                "url": s.url,
                "name": self.registry.specs[s.url].name,
                "status": self.registry.status_of(s.url),
                "healthy": s.healthy,
                "stale": s.stale,
                "metrics": s.metrics.model_dump() if s.metrics else None,
                "last_updated_ts": s.last_updated_ts,
            }
            for s in states
        ]

    async def preview(self, request: GenerateRequest) -> dict[str, Any]:
        """Dry-run: score candidates exactly as /generate would, without forwarding."""
        strategy = request.routing_strategy or self.raw["router"].get("default_strategy", "kv_aware")
        request = request.model_copy(update={"routing_strategy": strategy})
        states = self.registry.get_states()
        ranked, uncertainty, scoring, extra = await self.compute_ranked_scores(request, states, strategy, preview=True)
        healthy = [r for r in ranked if r.healthy]
        trace = {
            "strategy": strategy,
            "uncertainty": uncertainty,
            "scoring": scoring.model_dump(),
            "routing_scores": [r.model_dump() for r in ranked],
            "attempts": [],
            "selected_node": None,
            **extra,
        }
        explanation = explain(trace, self.node_names())
        # Replace the generic "no candidate" closing line for a dry run.
        explanation = [e for e in explanation if not e.startswith("No candidate could serve")]
        explanation.append(
            f"Would route to {self.registry.specs[healthy[0].node_url].name} first." if healthy else "No healthy candidate: /generate would return 503."
        )
        return {
            **trace,
            "would_select": healthy[0].node_url if healthy else None,
            "weights": self.weights.model_dump(),
            "max_active_requests": self.max_active_requests,
            "node_snapshot": self._node_snapshot(states),
            "explanation": explanation,
            "preview": True,
        }

    async def route(self, request: GenerateRequest, source: str = "api", request_id: str | None = None) -> GenerateResponse:
        request_id = request_id or str(uuid.uuid4())
        strategy = request.routing_strategy or self.raw["router"].get("default_strategy", "kv_aware")
        request = request.model_copy(update={"routing_strategy": strategy})
        t0 = time.perf_counter()
        ts = time.time()
        timeline: list[TimelineEvent] = []

        def mark(stage: str, detail: str = "") -> None:
            timeline.append(TimelineEvent(t_ms=round((time.perf_counter() - t0) * 1000, 3), stage=stage, detail=detail))

        self.metrics.active_requests += 1
        mark("received", f"strategy={strategy}")
        self.events.publish(
            "request.started",
            {"request_id": request_id, "strategy": strategy, "source": source, "prompt_preview": request.prompt[:120]},
        )
        trace: dict[str, Any] = {
            "request_id": request_id,
            "ts": ts,
            "strategy": strategy,
            "source": source,
            "prompt": request.prompt[:4000],
            "prompt_preview": request.prompt[:200],
            "max_tokens": request.max_tokens,
            "temperature": request.temperature,
            "session_id": request.session_id,
            "weights": self.weights.model_dump(),
            "max_active_requests": self.max_active_requests,
        }
        try:
            states = self.registry.get_states()
            trace["node_snapshot"] = self._node_snapshot(states)
            mark("node_states_read", f"{sum(s.healthy for s in states)}/{len(states)} healthy")

            if not any(s.healthy for s in states):
                mark("rejected", "no healthy nodes")
                self._fail(trace, timeline, t0, "No healthy nodes available for routing", [], [])
                raise RoutingFailure(503, "No healthy nodes available for routing", request_id, trace)

            try:
                ranked, uncertainty, scoring, extra = await self.compute_ranked_scores(request, states, strategy)
            except RustUnavailable as exc:
                msg = f"Rust scorer unavailable and rust_scorer.on_failure=reject ({exc})"
                mark("rejected", "rust scorer unavailable")
                self._fail(trace, timeline, t0, msg, [], [])
                raise RoutingFailure(503, msg, request_id, trace)
            trace.update(extra)
            mark("uncertainty_estimated", f"{uncertainty:.4f}")
            mark("candidates_scored", f"{scoring.scorer} scorer, {len(ranked)} candidates")
            trace["uncertainty"] = uncertainty
            trace["scoring"] = scoring.model_dump()
            trace["routing_scores"] = [r.model_dump() for r in ranked]
            self.events.publish(
                "routing.decision",
                {
                    "request_id": request_id,
                    "strategy": strategy,
                    "scorer": scoring.scorer,
                    "rust_error": scoring.rust_error,
                    "uncertainty": uncertainty,
                    "ranking": [{"node_url": r.node_url, "score": r.score, "healthy": r.healthy} for r in ranked],
                },
            )

            state_by_url = {s.url: s for s in states}
            tried: list[str] = []
            attempts: list[AttemptRecord] = []
            upstream_latency_ms = 0.0
            upstream_response: dict[str, Any] | None = None
            selected: str | None = None
            forward_timeout = float(self.raw["timeouts"]["forward_request_timeout_s"])

            for rank, breakdown in enumerate(ranked):
                candidate = state_by_url[breakdown.node_url]
                if not candidate.healthy:
                    mark("candidate_skipped", f"{self.registry.specs[candidate.url].name} unhealthy")
                    continue
                spec = self.registry.specs[candidate.url]
                backend = self.backends[spec.backend]
                tried.append(candidate.url)
                start_ms = (time.perf_counter() - t0) * 1000
                mark("attempt_started", f"{spec.name} (rank {rank + 1})")
                try:
                    up_started = time.perf_counter()
                    upstream_response = await backend.generate(self.client, spec, request, forward_timeout)
                    upstream_latency_ms = (time.perf_counter() - up_started) * 1000.0
                    selected = candidate.url
                    attempts.append(
                        AttemptRecord(node_url=candidate.url, rank=rank + 1, started_ms=round(start_ms, 3),
                                      duration_ms=round(upstream_latency_ms, 3), ok=True, status_code=200)
                    )
                    self.registry.record_attempt(candidate.url, ok=True)
                    mark("attempt_succeeded", f"{spec.name} in {upstream_latency_ms:.1f} ms")
                    break
                except Exception as exc:
                    duration = (time.perf_counter() - up_started) * 1000.0
                    err = str(exc) or exc.__class__.__name__
                    status_code = getattr(exc, "status_code", None)
                    logger.warning("Forwarding failed for node %s: %s", candidate.url, err)
                    attempts.append(
                        AttemptRecord(node_url=candidate.url, rank=rank + 1, started_ms=round(start_ms, 3),
                                      duration_ms=round(duration, 3), ok=False, status_code=status_code, error=err[:300])
                    )
                    self.registry.record_attempt(candidate.url, ok=False, error=err[:300])
                    self.registry.mark_degraded(candidate.url)
                    self.metrics.record_fallback()
                    mark("attempt_failed", f"{spec.name}: {err[:120]}")
                    self.events.publish(
                        "request.fallback",
                        {"request_id": request_id, "failed_node": candidate.url, "error": err[:300], "attempt": len(attempts)},
                    )

            trace["tried_nodes"] = tried
            trace["attempts"] = [a.model_dump() for a in attempts]
            # A request "fell back" when a failed attempt was followed by another attempt.
            trace["fallback"] = any(not a.ok for a in attempts[:-1])
            if trace["fallback"]:
                self.metrics.fallback_requests += 1

            if selected is None or upstream_response is None:
                mark("failed", "all candidates failed")
                self._fail(trace, timeline, t0, "All candidate nodes failed during forwarding", tried, attempts, scoring)
                raise RoutingFailure(503, "All candidate nodes failed during forwarding", request_id, trace)

            router_latency_ms = (time.perf_counter() - t0) * 1000.0
            mark("completed", f"served by {self.registry.specs[selected].name}")
            self.metrics.record_selection(selected)
            self.metrics.record_request(uncertainty=uncertainty, router_latency_ms=router_latency_ms, upstream_latency_ms=upstream_latency_ms)
            self.metrics.record_routing(strategy, scoring.scorer, scoring.rust_error is not None)

            backend_kind = self.registry.specs[selected].backend
            trace.update(
                {
                    "status": "success",
                    "selected_node": selected,
                    "router_latency_ms": round(router_latency_ms, 3),
                    "upstream_latency_ms": round(upstream_latency_ms, 3),
                    "backend": backend_kind,
                    "upstream_response": upstream_response,
                    "timeline": [t.model_dump() for t in timeline],
                }
            )
            trace["explanation"] = explain(trace, self.node_names())
            self._persist(trace)
            self.events.publish("request.completed", self._summary(trace))

            return GenerateResponse(
                request_id=request_id,
                selected_node=selected,
                tried_nodes=tried,
                uncertainty=uncertainty,
                routing_scores=ranked,
                router_metrics=self.metrics.snapshot(),
                upstream_response=upstream_response,
                routing_strategy=strategy,
                scoring=scoring,
                attempts=attempts,
                fallback=trace["fallback"],
                router_latency_ms=round(router_latency_ms, 3),
                upstream_latency_ms=round(upstream_latency_ms, 3),
                backend=backend_kind,
                timeline=timeline,
                explanation=trace["explanation"],
            )
        finally:
            self.metrics.active_requests -= 1

    def _fail(self, trace, timeline, t0, message, tried, attempts, scoring: ScoringInfo | None = None) -> None:
        self.metrics.record_failed_request()
        if scoring is not None:
            self.metrics.record_routing(trace["strategy"], scoring.scorer, scoring.rust_error is not None)
        trace.update(
            {
                "status": "failed",
                "error": message,
                "selected_node": None,
                "tried_nodes": tried,
                "attempts": [a.model_dump() for a in attempts],
                "fallback": any(not a.ok for a in attempts[:-1]),
                "router_latency_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                "upstream_latency_ms": None,
                "timeline": [t.model_dump() for t in timeline],
            }
        )
        trace.setdefault("routing_scores", [])
        trace["explanation"] = explain(trace, self.node_names()) if trace["routing_scores"] else [message + "."]
        self._persist(trace)
        self.events.publish("request.failed", self._summary(trace))

    def _persist(self, trace: dict[str, Any]) -> None:
        try:
            self.store.save_request(trace)
        except Exception:
            logger.exception("Failed to persist request trace %s", trace.get("request_id"))

    @staticmethod
    def _summary(trace: dict[str, Any]) -> dict[str, Any]:
        return {
            k: trace.get(k)
            for k in (
                "request_id", "ts", "status", "strategy", "source", "selected_node", "tried_nodes", "fallback",
                "uncertainty", "router_latency_ms", "upstream_latency_ms", "error", "prompt_preview", "backend",
            )
        } | {"scorer": (trace.get("scoring") or {}).get("scorer")}
