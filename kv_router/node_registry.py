from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections import deque
from typing import Any, Callable

import httpx

from kv_router.backends import InferenceBackend, MockBackend
from kv_router.config import NodeSpec
from kv_router.models import NodeMetrics, NodeState

logger = logging.getLogger(__name__)

EventCallback = Callable[[str, dict[str, Any]], None]


class NodeStats:
    def __init__(self) -> None:
        self.selections = 0  # requests this node finally served
        self.attempts = 0  # forward attempts (incl. failed ones)
        self.failures = 0  # failed forward attempts
        self.last_selected_ts: float | None = None
        self.last_failure_ts: float | None = None
        self.last_failure: str | None = None
        self.health_checks = 0
        self.health_check_failures = 0


class NodeRegistry:
    def __init__(
        self,
        nodes: list[str] | list[NodeSpec],
        interval_s: float,
        stale_after_s: float,
        degrade_duration_s: float,
        timeout_s: float,
        backends: dict[str, InferenceBackend] | None = None,
        client: httpx.AsyncClient | None = None,
        on_event: EventCallback | None = None,
        history_points: int = 180,
    ) -> None:
        self.specs: dict[str, NodeSpec] = {}
        for i, n in enumerate(nodes):
            spec = n if isinstance(n, NodeSpec) else NodeSpec(url=n, name=f"node{i + 1}")
            self.specs[spec.url] = spec
        self.nodes = list(self.specs)  # kept for backward compatibility
        self.interval_s = interval_s
        self.stale_after_s = stale_after_s
        self.degrade_duration_s = degrade_duration_s
        self.timeout_s = timeout_s
        self.backends = backends or {"mock": MockBackend()}
        self._client = client
        self._owns_client = client is None
        self._on_event = on_event or (lambda _t, _d: None)

        self._state: dict[str, NodeState] = {url: NodeState(url=url) for url in self.nodes}
        self._degraded_until: dict[str, float] = {}
        self.stats: dict[str, NodeStats] = {url: NodeStats() for url in self.nodes}
        self._status: dict[str, str] = {url: "unknown" for url in self.nodes}
        self._status_since: dict[str, float] = {url: time.time() for url in self.nodes}
        self.history: dict[str, deque] = {url: deque(maxlen=history_points) for url in self.nodes}
        self._task: asyncio.Task | None = None
        self._running = False
        self.poll_count = 0
        self.last_poll_ts: float | None = None

    # ----- lifecycle ----------------------------------------------------
    async def start(self) -> None:
        if self._client is None:
            self._client = httpx.AsyncClient()
        self._running = True
        self._task = asyncio.create_task(self._poll_loop())
        logger.info("NodeRegistry polling started")

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._task
        if self._owns_client and self._client is not None:
            await self._client.aclose()
            self._client = None
        logger.info("NodeRegistry polling stopped")

    async def _poll_loop(self) -> None:
        while self._running:
            try:
                await self.refresh_all()
            except Exception:  # never let the poller die
                logger.exception("Node polling iteration failed")
            await asyncio.sleep(self.interval_s)

    async def refresh_all(self) -> None:
        if self._client is None:
            self._client = httpx.AsyncClient()
        await asyncio.gather(*(self._refresh_one(self._client, url) for url in self.nodes))
        self.poll_count += 1
        self.last_poll_ts = time.time()
        self._publish_states()

    async def _refresh_one(self, client: httpx.AsyncClient, url: str) -> None:
        spec = self.specs[url]
        stats = self.stats[url]
        stats.health_checks += 1
        backend = self.backends.get(spec.backend)
        state = self._state[url]
        try:
            if backend is None:
                raise RuntimeError(f"no backend registered for kind {spec.backend!r}")
            metrics: NodeMetrics = await backend.fetch_metrics(client, spec, self.timeout_s)
            state.metrics = metrics
            state.last_updated_ts = time.time()
            state.last_error = None
            state.healthy = time.time() >= self._degraded_until.get(url, 0.0)
            state.stale = False
            cap = max(1, metrics.kv_capacity_mb)
            self.history[url].append(
                {
                    "ts": state.last_updated_ts,
                    "kv_util": min(1.0, max(0, metrics.kv_used_mb) / cap),
                    "active_requests": metrics.active_requests,
                }
            )
        except Exception as exc:
            stats.health_check_failures += 1
            state.last_error = str(exc) or exc.__class__.__name__
            state.healthy = False
            state.stale = True
            logger.warning("Failed to refresh metrics for node %s: %s", url, state.last_error)

    # ----- health -------------------------------------------------------
    def mark_degraded(self, url: str, reason: str = "temporarily degraded after upstream failure") -> None:
        self._degraded_until[url] = time.time() + self.degrade_duration_s
        state = self._state[url]
        state.healthy = False
        state.last_error = reason
        self._update_status(url, state)

    def clear_degraded(self, url: str | None = None) -> None:
        targets = [url] if url else list(self.nodes)
        for u in targets:
            self._degraded_until.pop(u, None)

    def degraded_until(self, url: str) -> float | None:
        until = self._degraded_until.get(url)
        return until if until and until > time.time() else None

    def get_states(self) -> list[NodeState]:
        now = time.time()
        states: list[NodeState] = []

        for url, state in self._state.items():
            degraded = now < self._degraded_until.get(url, 0.0)
            stale = not state.last_updated_ts or (now - state.last_updated_ts > self.stale_after_s)

            state.stale = stale
            state.healthy = (not degraded) and state.metrics is not None and not stale and state.last_error is None
            self._update_status(url, state)
            states.append(state)

        return states

    def status_of(self, url: str) -> str:
        return self._status[url]

    def _classify(self, url: str, state: NodeState) -> str:
        if state.healthy:
            return "healthy"
        if self.degraded_until(url):
            return "degraded"
        if state.last_updated_ts is None and state.last_error is None:
            return "unknown"
        if state.last_error:
            return "unreachable"
        return "stale"

    def _update_status(self, url: str, state: NodeState) -> None:
        new = self._classify(url, state)
        old = self._status[url]
        if new != old:
            self._status[url] = new
            self._status_since[url] = time.time()
            self._on_event(
                "node.health_changed",
                {"node_url": url, "node_name": self.specs[url].name, "from": old, "to": new, "reason": state.last_error},
            )

    # ----- stats --------------------------------------------------------
    def record_attempt(self, url: str, ok: bool, error: str | None = None) -> None:
        stats = self.stats[url]
        stats.attempts += 1
        if ok:
            stats.selections += 1
            stats.last_selected_ts = time.time()
        else:
            stats.failures += 1
            stats.last_failure_ts = time.time()
            stats.last_failure = error

    def reset_stats(self) -> None:
        self.stats = {url: NodeStats() for url in self.nodes}

    # ----- views --------------------------------------------------------
    def describe(self, url: str, max_active_requests: int) -> dict[str, Any]:
        state = self._state[url]
        spec = self.specs[url]
        stats = self.stats[url]
        m = state.metrics
        util = None
        if m is not None:
            cap = max(1, m.kv_capacity_mb)
            util = min(1.0, max(0, m.kv_used_mb) / cap)
        return {
            "url": url,
            "name": spec.name,
            "backend": spec.backend,
            "model": spec.model,
            "status": self._status[url],
            "status_since": self._status_since[url],
            "healthy": state.healthy,
            "stale": state.stale,
            "last_error": state.last_error,
            "last_updated_ts": state.last_updated_ts,
            "degraded_until": self.degraded_until(url),
            "metrics": m.model_dump() if m else None,
            "kv_utilization": util,
            "kv_free": (m.kv_capacity_mb - min(m.kv_used_mb, m.kv_capacity_mb)) if m else None,
            "load_ratio": min(1.0, m.active_requests / max(1, max_active_requests)) if m else None,
            "stats": {
                "selections": stats.selections,
                "attempts": stats.attempts,
                "failures": stats.failures,
                "failure_ratio": (stats.failures / stats.attempts) if stats.attempts else None,
                "last_selected_ts": stats.last_selected_ts,
                "last_failure_ts": stats.last_failure_ts,
                "last_failure": stats.last_failure,
                "health_checks": stats.health_checks,
                "health_check_failures": stats.health_check_failures,
            },
        }

    def describe_all(self, max_active_requests: int) -> list[dict[str, Any]]:
        self.get_states()
        return [self.describe(url, max_active_requests) for url in self.nodes]

    def _publish_states(self) -> None:
        self._on_event(
            "nodes.snapshot",
            {
                "nodes": [
                    {
                        "url": url,
                        "status": self._status[url],
                        "kv_utilization": (
                            min(1.0, s.metrics.kv_used_mb / max(1, s.metrics.kv_capacity_mb)) if s.metrics else None
                        ),
                        "metrics": s.metrics.model_dump() if s.metrics else None,
                        "last_updated_ts": s.last_updated_ts,
                    }
                    for url, s in ((u, st) for u, st in zip(self.nodes, self.get_states()))
                ]
            },
        )
