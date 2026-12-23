from __future__ import annotations

import time
from collections import Counter, deque

from kv_router.models import RouterMetricsSnapshot


def percentile(values: list[float], q: float) -> float | None:
    """Nearest-rank-with-interpolation percentile (q in [0, 100])."""
    if not values:
        return None
    data = sorted(values)
    if len(data) == 1:
        return data[0]
    pos = (len(data) - 1) * q / 100.0
    lo = int(pos)
    hi = min(lo + 1, len(data) - 1)
    return data[lo] + (data[hi] - data[lo]) * (pos - lo)


class RouterMetrics:
    """Router counters.

    Note on semantics (unchanged from the original implementation):
    `requests_total` counts requests that were *successfully* routed;
    `requests_failed` counts requests that could not be served.
    """

    def __init__(self, bucket_s: int = 5, buckets: int = 120, samples: int = 2000) -> None:
        self.started_at = time.time()
        self.requests_total = 0
        self.requests_failed = 0
        self.fallbacks_total = 0
        self.selected_per_node: dict[str, int] = {}
        self._uncertainty_sum = 0.0
        self._router_latency_sum_ms = 0.0
        self._upstream_latency_sum_ms = 0.0
        # extended
        self.active_requests = 0
        self.fallback_requests = 0  # requests that needed >= 1 fallback
        self.per_strategy: Counter[str] = Counter()
        self.per_scorer: Counter[str] = Counter()
        self.rust_fallbacks = 0
        self.bucket_s = bucket_s
        self._buckets: deque[dict] = deque(maxlen=buckets)
        self._router_latencies: deque[float] = deque(maxlen=samples)

    # --- original API ---------------------------------------------------
    def record_request(self, uncertainty: float, router_latency_ms: float, upstream_latency_ms: float) -> None:
        self.requests_total += 1
        self._uncertainty_sum += uncertainty
        self._router_latency_sum_ms += router_latency_ms
        self._upstream_latency_sum_ms += upstream_latency_ms
        self._router_latencies.append(router_latency_ms)
        b = self._bucket()
        b["ok"] += 1
        b["router_latency_sum"] += router_latency_ms
        b["upstream_latency_sum"] += upstream_latency_ms

    def record_failed_request(self) -> None:
        self.requests_failed += 1
        self._bucket()["failed"] += 1

    def record_fallback(self) -> None:
        self.fallbacks_total += 1
        self._bucket()["fallbacks"] += 1

    def record_selection(self, node_url: str) -> None:
        self.selected_per_node[node_url] = self.selected_per_node.get(node_url, 0) + 1

    def snapshot(self) -> RouterMetricsSnapshot:
        requests = self.requests_total if self.requests_total > 0 else 1
        return RouterMetricsSnapshot(
            uptime_seconds=round(time.time() - self.started_at, 3),
            requests_total=self.requests_total,
            requests_failed=self.requests_failed,
            fallbacks_total=self.fallbacks_total,
            selected_per_node=dict(self.selected_per_node),
            avg_uncertainty=round(self._uncertainty_sum / requests, 6) if self.requests_total else 0.0,
            avg_router_latency_ms=round(self._router_latency_sum_ms / requests, 3) if self.requests_total else 0.0,
            avg_upstream_latency_ms=round(self._upstream_latency_sum_ms / requests, 3) if self.requests_total else 0.0,
        )

    # --- extended -------------------------------------------------------
    def record_routing(self, strategy: str, scorer: str, rust_fell_back: bool) -> None:
        self.per_strategy[strategy] += 1
        self.per_scorer[scorer] += 1
        if rust_fell_back:
            self.rust_fallbacks += 1

    def _bucket(self) -> dict:
        start = int(time.time() // self.bucket_s * self.bucket_s)
        if not self._buckets or self._buckets[-1]["ts"] != start:
            self._buckets.append(
                {"ts": start, "ok": 0, "failed": 0, "fallbacks": 0, "router_latency_sum": 0.0, "upstream_latency_sum": 0.0}
            )
        return self._buckets[-1]

    def timeseries(self) -> list[dict]:
        out = []
        for b in self._buckets:
            ok = b["ok"]
            out.append(
                {
                    "ts": b["ts"],
                    "requests": ok + b["failed"],
                    "succeeded": ok,
                    "failed": b["failed"],
                    "fallbacks": b["fallbacks"],
                    "avg_router_latency_ms": round(b["router_latency_sum"] / ok, 3) if ok else None,
                    "avg_upstream_latency_ms": round(b["upstream_latency_sum"] / ok, 3) if ok else None,
                }
            )
        return out

    def latency_percentiles(self) -> dict[str, float | None]:
        data = list(self._router_latencies)
        return {f"p{q}": (round(v, 3) if (v := percentile(data, q)) is not None else None) for q in (50, 95, 99)}

    def reset(self) -> None:
        # Requests in flight are still running: keep their count so the
        # matching decrement does not drive active_requests negative.
        in_flight = self.active_requests
        self.__init__(bucket_s=self.bucket_s, buckets=self._buckets.maxlen or 120, samples=self._router_latencies.maxlen or 2000)
        self.active_requests = in_flight
