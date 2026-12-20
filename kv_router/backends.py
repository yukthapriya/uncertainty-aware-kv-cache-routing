"""Inference backend abstraction.

MockBackend  - the repository's mock nodes (GET /metrics JSON, POST /generate).
VLLMBackend  - a real vLLM OpenAI-compatible server:
                 health  : GET  /health
                 metrics : GET  /metrics  (Prometheus text format)
                 generate: POST /v1/completions

vLLM does not expose KV-cache usage in MB. It exposes a usage *fraction*
(`vllm:kv_cache_usage_perc`, or `vllm:gpu_cache_usage_perc` on older
releases). We map it to a 0..100 scale with kv_unit="percent"; every scoring
term only uses the used/capacity ratio, so the routing formula is unchanged.
Prefix-cache hit rate is reported only if the server exposes the counters.
"""
from __future__ import annotations

import re
from abc import ABC, abstractmethod
from typing import Any

import httpx

from kv_router.config import NodeSpec
from kv_router.models import GenerateRequest, NodeMetrics


class BackendError(RuntimeError):
    def __init__(self, message: str, status_code: int | None = None) -> None:
        super().__init__(message)
        self.status_code = status_code


class InferenceBackend(ABC):
    kind: str

    @abstractmethod
    async def fetch_metrics(self, client: httpx.AsyncClient, node: NodeSpec, timeout_s: float) -> NodeMetrics: ...

    @abstractmethod
    async def generate(
        self, client: httpx.AsyncClient, node: NodeSpec, request: GenerateRequest, timeout_s: float
    ) -> dict[str, Any]: ...


def _raise_for_status(response: httpx.Response) -> None:
    if response.status_code >= 400:
        detail = response.text[:300]
        raise BackendError(f"HTTP {response.status_code}: {detail}", status_code=response.status_code)


class MockBackend(InferenceBackend):
    kind = "mock"

    def __init__(self, generate_path: str = "/generate") -> None:
        self.generate_path = generate_path

    async def fetch_metrics(self, client, node, timeout_s):
        response = await client.get(f"{node.url}/metrics", timeout=timeout_s)
        _raise_for_status(response)
        data = response.json()
        return NodeMetrics(
            kv_used_mb=data["kv_used_mb"],
            kv_capacity_mb=data["kv_capacity_mb"],
            active_requests=data["active_requests"],
            kv_unit="mb",
        )

    async def generate(self, client, node, request, timeout_s):
        response = await client.post(f"{node.url}{self.generate_path}", json=request.model_dump(), timeout=timeout_s)
        _raise_for_status(response)
        body = response.json()
        body.setdefault("backend", "mock")
        body.setdefault("mock", True)
        return body


_PROM_LINE = re.compile(r"^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+([-+0-9.eEinfINFaN]+)")


def parse_prometheus(text: str) -> dict[str, list[float]]:
    """Minimal Prometheus text parser: metric name -> list of sample values."""
    samples: dict[str, list[float]] = {}
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        m = _PROM_LINE.match(line.strip())
        if not m:
            continue
        try:
            value = float(m.group(3))
        except ValueError:
            continue
        samples.setdefault(m.group(1), []).append(value)
    return samples


def vllm_metrics_from_prometheus(text: str) -> NodeMetrics:
    samples = parse_prometheus(text)

    usage = samples.get("vllm:kv_cache_usage_perc") or samples.get("vllm:gpu_cache_usage_perc")
    if not usage:
        raise BackendError("vLLM /metrics does not expose vllm:kv_cache_usage_perc or vllm:gpu_cache_usage_perc")
    usage_frac = max(0.0, min(1.0, sum(usage) / len(usage)))

    running = int(sum(samples.get("vllm:num_requests_running", [0.0])))
    waiting_vals = samples.get("vllm:num_requests_waiting")
    waiting = int(sum(waiting_vals)) if waiting_vals else None

    hit_rate: float | None = None
    hits, queries = samples.get("vllm:prefix_cache_hits_total"), samples.get("vllm:prefix_cache_queries_total")
    if hits and queries and sum(queries) > 0:
        hit_rate = sum(hits) / sum(queries)
    elif samples.get("vllm:gpu_prefix_cache_hit_rate"):
        vals = samples["vllm:gpu_prefix_cache_hit_rate"]
        hit_rate = sum(vals) / len(vals)

    return NodeMetrics(
        kv_used_mb=round(usage_frac * 100),
        kv_capacity_mb=100,
        active_requests=running,
        kv_unit="percent",
        waiting_requests=waiting,
        prefix_cache_hit_rate=hit_rate,
    )


class VLLMBackend(InferenceBackend):
    kind = "vllm"

    def __init__(self) -> None:
        self._model_cache: dict[str, str] = {}

    async def fetch_metrics(self, client, node, timeout_s):
        health = await client.get(f"{node.url}/health", timeout=timeout_s)
        _raise_for_status(health)
        response = await client.get(f"{node.url}/metrics", timeout=timeout_s)
        _raise_for_status(response)
        return vllm_metrics_from_prometheus(response.text)

    async def _model_for(self, client, node, timeout_s) -> str:
        if node.model:
            return node.model
        if node.url not in self._model_cache:
            response = await client.get(f"{node.url}/v1/models", timeout=timeout_s)
            _raise_for_status(response)
            models = response.json().get("data", [])
            if not models:
                raise BackendError("vLLM /v1/models returned no models")
            self._model_cache[node.url] = models[0]["id"]
        return self._model_cache[node.url]

    async def generate(self, client, node, request, timeout_s):
        model = await self._model_for(client, node, timeout_s)
        payload: dict[str, Any] = {
            "model": model,
            "prompt": request.prompt,
            "max_tokens": request.max_tokens,
            "temperature": request.temperature,
        }
        if request.session_id:
            payload["user"] = request.session_id
        response = await client.post(f"{node.url}/v1/completions", json=payload, timeout=timeout_s)
        _raise_for_status(response)
        body = response.json()
        choice = (body.get("choices") or [{}])[0]
        return {
            "node": node.name,
            "backend": "vllm",
            "mock": False,
            "model": body.get("model", model),
            "text": choice.get("text", ""),
            "finish_reason": choice.get("finish_reason"),
            "usage": body.get("usage"),
        }


def build_backends(generate_path: str) -> dict[str, InferenceBackend]:
    return {"mock": MockBackend(generate_path), "vllm": VLLMBackend()}
