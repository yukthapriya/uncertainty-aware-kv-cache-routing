"""Benchmark core shared by `benchmark.py` (CLI) and the router's
/api/benchmarks endpoints.

Every request is a real HTTP POST to the router's /generate endpoint; the
latency reported is client-observed end-to-end latency. Against mock nodes
this measures router overhead + simulated upstream delay, NOT model
inference performance.
"""
from __future__ import annotations

import asyncio
import collections
import time
from typing import Any, Awaitable, Callable

import httpx

from kv_router.metrics import percentile

# The original benchmark prompts, unchanged.
DEFAULT_PROMPTS = [
    "Explain uncertainty-aware KV-cache routing in vLLM.",
    "Summarize how KV-cache pressure affects distributed inference latency.",
    "Describe a Kubernetes-native inference gateway for vLLM.",
    "Compare round-robin routing with cache-aware routing for LLM serving.",
    "Explain how repeated system prefixes can improve cache locality in distributed inference.",
]

WORKLOADS: dict[str, dict[str, Any]] = {
    "default": {
        "label": "Original benchmark prompts",
        "description": "The 5 prompts from the original benchmark.py, 3 rotating sessions, temperature 0.3-0.9.",
        "prompts": DEFAULT_PROMPTS,
        "sessions": 3,
    },
    "short_chat": {
        "label": "Short chat turns",
        "description": "Short, low-uncertainty prompts with many distinct sessions.",
        "prompts": ["Hi, how are you?", "What is a KV cache?", "Define latency.", "Thanks!", "Summarize in one line."],
        "sessions": 12,
    },
    "long_context": {
        "label": "Long, high-uncertainty prompts",
        "description": "Long prompts with identifiers/paths/numbers that raise the heuristic uncertainty score.",
        "prompts": [
            (
                "Given the trace at /var/log/infer_node_7/run_2025_11_03.log with 4096 token windows, 128 concurrent "
                "sequences and block_size=16, diagnose why p99 latency regressed by 37% after enabling chunked_prefill, "
                "and propose a remediation plan covering scheduler, cache eviction and admission control. "
            )
            * 2,
            (
                "Compare paged_attention_v2 and flash_attn_3 for batch_size=64, seq_len=8192, fp8 kv-cache on H100, "
                "including memory bandwidth, occupancy, kernel launch overhead and expected throughput in tokens/s. "
            )
            * 2,
        ],
        "sessions": 4,
    },
    "single_session": {
        "label": "Single sticky session",
        "description": "One session id for all requests (maximises the affinity term in kv_aware).",
        "prompts": DEFAULT_PROMPTS,
        "sessions": 1,
    },
}

ProgressCb = Callable[[dict[str, Any]], Awaitable[None] | None]


def build_payload(i: int, strategy: str, workload: str) -> dict[str, Any]:
    wl = WORKLOADS[workload]
    prompts = wl["prompts"]
    return {
        "prompt": prompts[i % len(prompts)],
        "max_tokens": 64,
        "temperature": round(0.3 + (i % 4) * 0.2, 2),
        "routing_strategy": strategy,
        "session_id": f"session-{i % wl['sessions']}",
    }


def summarize(strategy: str, records: list[dict[str, Any]], wall_s: float) -> dict[str, Any]:
    ok = [r for r in records if r["ok"]]
    latencies = [r["latency_ms"] for r in ok]
    selection = collections.Counter(r["selected_node"] for r in ok)
    scorers = collections.Counter(r.get("scorer") or "n/a" for r in ok)
    router_lat = [r["router_latency_ms"] for r in ok if r.get("router_latency_ms") is not None]

    def p(q: float) -> float | None:
        v = percentile(latencies, q)
        return round(v, 3) if v is not None else None

    return {
        "strategy": strategy,
        "total_requests": len(records),
        "successful_requests": len(ok),
        "failed_requests": len(records) - len(ok),
        "fallback_requests": sum(1 for r in ok if len(r.get("tried_nodes", [])) > 1),
        "fallback_attempts": sum(max(0, len(r.get("tried_nodes", [])) - 1) for r in ok),
        "avg_latency_ms": round(sum(latencies) / len(latencies), 3) if latencies else None,
        "p50_latency_ms": p(50),
        "p95_latency_ms": p(95),
        "p99_latency_ms": p(99),
        "min_latency_ms": round(min(latencies), 3) if latencies else None,
        "max_latency_ms": round(max(latencies), 3) if latencies else None,
        "avg_router_latency_ms": round(sum(router_lat) / len(router_lat), 3) if router_lat else None,
        "throughput_rps": round(len(ok) / wall_s, 3) if wall_s > 0 else None,
        "wall_time_s": round(wall_s, 3),
        "selection_distribution": dict(selection),
        "scorer_distribution": dict(scorers),
        "errors": collections.Counter(r.get("error") for r in records if not r["ok"]).most_common(5),
    }


async def run_strategy(
    client: httpx.AsyncClient,
    router_url: str,
    strategy: str,
    num_requests: int,
    concurrency: int,
    workload: str = "default",
    on_progress: ProgressCb | None = None,
    headers: dict[str, str] | None = None,
    cancel: asyncio.Event | None = None,
) -> dict[str, Any]:
    generate_url = router_url.rstrip("/") + "/generate"
    records: list[dict[str, Any]] = []
    queue: asyncio.Queue[int] = asyncio.Queue()
    for i in range(num_requests):
        queue.put_nowait(i)

    async def worker() -> None:
        while not queue.empty():
            if cancel is not None and cancel.is_set():
                return
            i = queue.get_nowait()
            payload = build_payload(i, strategy, workload)
            started = time.perf_counter()
            rec: dict[str, Any] = {"index": i}
            try:
                response = await client.post(generate_url, json=payload, headers=headers)
                rec["latency_ms"] = (time.perf_counter() - started) * 1000.0
                if response.status_code == 200:
                    data = response.json()
                    rec.update(
                        ok=True,
                        selected_node=data["selected_node"],
                        tried_nodes=data.get("tried_nodes", []),
                        uncertainty=data.get("uncertainty"),
                        router_latency_ms=data.get("router_latency_ms"),
                        scorer=(data.get("scoring") or {}).get("scorer"),
                        request_id=data.get("request_id"),
                    )
                else:
                    rec.update(ok=False, error=f"HTTP {response.status_code}")
            except Exception as exc:
                rec.update(ok=False, latency_ms=(time.perf_counter() - started) * 1000.0, error=exc.__class__.__name__)
            records.append(rec)
            if on_progress is not None:
                res = on_progress({"strategy": strategy, "completed": len(records), "total": num_requests, "last": rec})
                if asyncio.iscoroutine(res):
                    await res

    wall_started = time.perf_counter()
    await asyncio.gather(*(worker() for _ in range(max(1, min(concurrency, num_requests)))))
    wall_s = time.perf_counter() - wall_started
    result = summarize(strategy, records, wall_s)
    result["records"] = sorted(records, key=lambda r: r["index"])
    return result
