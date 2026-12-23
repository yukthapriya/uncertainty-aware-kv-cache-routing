"""Failure-simulation control plane (mock backend only).

All actions change the *mock node processes themselves* through their
/admin API; the router then discovers the consequences through its normal
paths (health polling, failed forwards, fallback). Nothing is faked in the
router or in the UI.
"""
from __future__ import annotations

import asyncio
import time
import uuid
from typing import Any

import httpx
from pydantic import BaseModel, Field

from kv_router.engine import RoutingEngine, RoutingFailure
from kv_router.events import EventBus
from kv_router.models import GenerateRequest, RoutingStrategy
from kv_router.node_registry import NodeRegistry


class SimulationDisabled(Exception):
    pass


class NodeBehaviourPatch(BaseModel):
    down: bool | None = None
    failure_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    kv_capacity_mb: int | None = Field(default=None, ge=1, le=1_048_576)
    kv_used_mb_base: int | None = Field(default=None, ge=0, le=1_048_576)
    active_requests_base: int | None = Field(default=None, ge=0, le=10_000)
    jitter: bool | None = None
    latency_min_ms: int | None = Field(default=None, ge=0, le=60_000)
    latency_max_ms: int | None = Field(default=None, ge=0, le=60_000)
    # Router-side: refresh health immediately (default) or let the next
    # scheduled poll discover the change.
    refresh: bool = True


class BurstRequest(BaseModel):
    count: int = Field(default=10, ge=1, le=200)
    concurrency: int = Field(default=4, ge=1, le=32)
    routing_strategy: RoutingStrategy | None = None
    prompt: str = Field(default="Explain how KV-cache pressure affects routing decisions.", min_length=1, max_length=4000)
    temperature: float = Field(default=0.7, ge=0.0, le=2.0)


class SimulationController:
    def __init__(
        self,
        registry: NodeRegistry,
        engine: RoutingEngine,
        events: EventBus,
        client: httpx.AsyncClient,
        enabled: bool,
        mock_admin_token: str | None = None,
    ) -> None:
        self.registry = registry
        self.engine = engine
        self.events = events
        self.client = client
        self.enabled = enabled
        self.mock_admin_token = mock_admin_token

    def _guard(self, url: str | None = None) -> None:
        if not self.enabled:
            raise SimulationDisabled("Failure simulation is disabled (non-mock backend or KVROUTE_SIMULATION_ENABLED=false)")
        if url is not None:
            spec = self.registry.specs.get(url)
            if spec is None:
                raise KeyError(url)
            if spec.backend != "mock":
                raise SimulationDisabled(f"Node {url} is not a mock node")

    @property
    def _headers(self) -> dict[str, str]:
        return {"X-Admin-Token": self.mock_admin_token} if self.mock_admin_token else {}

    async def node_state(self, url: str) -> dict[str, Any]:
        self._guard(url)
        try:
            r = await self.client.get(f"{url}/admin/state", headers=self._headers, timeout=2.0)
            r.raise_for_status()
            return {"reachable": True, **r.json()}
        except Exception as exc:
            return {"reachable": False, "error": str(exc) or exc.__class__.__name__}

    async def all_states(self) -> list[dict[str, Any]]:
        self._guard()
        urls = [u for u, s in self.registry.specs.items() if s.backend == "mock"]
        states = await asyncio.gather(*(self.node_state(u) for u in urls))
        return [{"url": u, "name": self.registry.specs[u].name, **s} for u, s in zip(urls, states)]

    async def patch_node(self, url: str, patch: NodeBehaviourPatch) -> dict[str, Any]:
        self._guard(url)
        body = patch.model_dump(exclude_none=True, exclude={"refresh"})
        r = await self.client.post(f"{url}/admin/state", json=body, headers=self._headers, timeout=2.0)
        r.raise_for_status()
        result = r.json()
        if patch.down is False:
            # Operator-initiated recovery also lifts the router-side degrade window.
            self.registry.clear_degraded(url)
        self.events.publish("simulation.node_updated", {"node_url": url, "changes": body, "behaviour": result.get("behaviour")})
        if patch.refresh:
            await self.registry.refresh_all()
        return result

    async def reset(self, clear_metrics: bool = False) -> dict[str, Any]:
        self._guard()
        urls = [u for u, s in self.registry.specs.items() if s.backend == "mock"]
        results = []
        for u in urls:
            try:
                r = await self.client.post(f"{u}/admin/reset", headers=self._headers, timeout=2.0)
                r.raise_for_status()
                results.append({"url": u, "ok": True})
            except Exception as exc:
                results.append({"url": u, "ok": False, "error": str(exc) or exc.__class__.__name__})
        self.registry.clear_degraded()
        if clear_metrics:
            self.engine.metrics.reset()
            self.registry.reset_stats()
        self.events.publish("simulation.reset", {"nodes": results, "metrics_cleared": clear_metrics})
        await self.registry.refresh_all()
        return {"nodes": results, "metrics_cleared": clear_metrics}

    async def burst(self, req: BurstRequest) -> dict[str, Any]:
        """Fire `count` real requests through the routing engine."""
        self._guard()
        burst_id = str(uuid.uuid4())[:8]
        sem = asyncio.Semaphore(req.concurrency)
        results: list[dict[str, Any]] = []
        started = time.perf_counter()

        async def one(i: int) -> None:
            async with sem:
                gr = GenerateRequest(
                    prompt=req.prompt,
                    temperature=req.temperature,
                    max_tokens=32,
                    session_id=f"burst-{burst_id}-{i % 4}",
                    routing_strategy=req.routing_strategy,
                )
                try:
                    resp = await self.engine.route(gr, source="simulation")
                    results.append({"ok": True, "request_id": resp.request_id, "selected_node": resp.selected_node,
                                    "tried_nodes": resp.tried_nodes, "fallback": resp.fallback})
                except RoutingFailure as f:
                    results.append({"ok": False, "request_id": f.request_id, "error": f.message,
                                    "tried_nodes": f.trace.get("tried_nodes", [])})

        await asyncio.gather(*(one(i) for i in range(req.count)))
        dist: dict[str, int] = {}
        for r in results:
            if r["ok"]:
                dist[r["selected_node"]] = dist.get(r["selected_node"], 0) + 1
        summary = {
            "burst_id": burst_id,
            "count": req.count,
            "succeeded": sum(r["ok"] for r in results),
            "failed": sum(not r["ok"] for r in results),
            "fallbacks": sum(1 for r in results if r.get("fallback")),
            "selection_distribution": dist,
            "wall_time_ms": round((time.perf_counter() - started) * 1000, 3),
            "results": results,
        }
        self.events.publish("simulation.burst_completed", {k: v for k, v in summary.items() if k != "results"})
        return summary
