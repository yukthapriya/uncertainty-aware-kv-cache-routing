"""Mock vLLM-style inference node.

It does NOT run a model. `/generate` returns a templated string after a
simulated delay, and `/metrics` reports *synthetic* KV-cache / load numbers
derived from the configured base values plus random jitter plus the number of
requests actually in flight on this process.

The `/admin/*` endpoints exist so the router's Failure Simulation Lab can
change this node's behaviour (hard down, failure rate, KV pressure, load).
Set MOCK_ADMIN_TOKEN to require an `X-Admin-Token` header on them.
"""
from __future__ import annotations

import asyncio
import hmac
import os
import random
import socket
import time

from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel, Field


class GenerateRequest(BaseModel):
    prompt: str
    max_tokens: int
    temperature: float
    stream: bool = False
    session_id: str | None = None


class NodeBehaviour(BaseModel):
    down: bool = False  # hard down: /metrics and /generate both return 503
    failure_rate: float = Field(default=0.0, ge=0.0, le=1.0)  # /generate only
    kv_capacity_mb: int = Field(default=8192, ge=1, le=1_048_576)
    kv_used_mb_base: int = Field(default=1024, ge=0, le=1_048_576)
    active_requests_base: int = Field(default=0, ge=0, le=10_000)
    jitter: bool = True
    latency_min_ms: int = Field(default=50, ge=0, le=60_000)
    latency_max_ms: int = Field(default=200, ge=0, le=60_000)


class BehaviourPatch(BaseModel):
    down: bool | None = None
    failure_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    kv_capacity_mb: int | None = Field(default=None, ge=1, le=1_048_576)
    kv_used_mb_base: int | None = Field(default=None, ge=0, le=1_048_576)
    active_requests_base: int | None = Field(default=None, ge=0, le=10_000)
    jitter: bool | None = None
    latency_min_ms: int | None = Field(default=None, ge=0, le=60_000)
    latency_max_ms: int | None = Field(default=None, ge=0, le=60_000)


def create_mock_app(
    node_name: str,
    kv_capacity_mb: int = 8192,
    failure_rate: float = 0.0,
    active_requests_base: int = 0,
    kv_used_mb_base: int = 1024,
    admin_token: str | None = None,
    latency_min_ms: int = 50,
    latency_max_ms: int = 200,
    rng: random.Random | None = None,
) -> FastAPI:
    app = FastAPI(title=f"mock-node {node_name}")
    rnd = rng or random.Random()
    initial = NodeBehaviour(
        failure_rate=failure_rate,
        kv_capacity_mb=kv_capacity_mb,
        kv_used_mb_base=kv_used_mb_base,
        active_requests_base=active_requests_base,
        latency_min_ms=latency_min_ms,
        latency_max_ms=latency_max_ms,
    )
    state = {"behaviour": initial.model_copy(), "inflight": 0, "served": 0, "failed": 0, "started": time.time()}

    def check_admin(token: str | None) -> None:
        if admin_token and not hmac.compare_digest((token or "").encode(), admin_token.encode()):
            raise HTTPException(status_code=401, detail="invalid admin token")

    @app.get("/metrics")
    async def metrics():
        b: NodeBehaviour = state["behaviour"]
        if b.down:
            raise HTTPException(status_code=503, detail=f"{node_name} is down (simulated)")
        kv_jitter = rnd.randint(-512, 512) if b.jitter else 0
        load_jitter = rnd.randint(0, 6) if b.jitter else 0
        kv_used_mb = min(b.kv_capacity_mb, max(0, b.kv_used_mb_base + kv_jitter))
        active_requests = max(0, b.active_requests_base + load_jitter + state["inflight"])
        return {
            "node_name": node_name,
            "backend": "mock",
            "kv_used_mb": kv_used_mb,
            "kv_capacity_mb": b.kv_capacity_mb,
            "active_requests": active_requests,
        }

    @app.get("/health")
    async def health():
        if state["behaviour"].down:
            raise HTTPException(status_code=503, detail=f"{node_name} is down (simulated)")
        return {"status": "ok", "node_name": node_name}

    @app.post("/generate")
    async def generate(req: GenerateRequest):
        b: NodeBehaviour = state["behaviour"]
        if b.down:
            state["failed"] += 1
            raise HTTPException(status_code=503, detail=f"{node_name} is down (simulated)")
        if rnd.random() < b.failure_rate:
            state["failed"] += 1
            raise HTTPException(status_code=503, detail=f"simulated failure from {node_name}")

        state["inflight"] += 1
        try:
            lo, hi = sorted((b.latency_min_ms, b.latency_max_ms))
            delay_ms = rnd.uniform(lo, hi)
            await asyncio.sleep(delay_ms / 1000.0)
        finally:
            state["inflight"] -= 1
        state["served"] += 1
        return {
            "node": node_name,
            "backend": "mock",
            "mock": True,
            "text": f"Mock response from {node_name} for prompt: {req.prompt[:80]}",
            "simulated_latency_ms": round(delay_ms, 3),
            "max_tokens": req.max_tokens,
            "temperature": req.temperature,
            "stream": req.stream,
            "session_id": req.session_id,
        }

    @app.get("/admin/state")
    async def get_state(x_admin_token: str | None = Header(default=None)):
        check_admin(x_admin_token)
        return {
            "node_name": node_name,
            "behaviour": state["behaviour"].model_dump(),
            "inflight": state["inflight"],
            "served": state["served"],
            "failed": state["failed"],
            "uptime_seconds": round(time.time() - state["started"], 3),
        }

    @app.post("/admin/state")
    async def patch_state(patch: BehaviourPatch, x_admin_token: str | None = Header(default=None)):
        check_admin(x_admin_token)
        updated = state["behaviour"].model_copy(update=patch.model_dump(exclude_none=True))
        state["behaviour"] = NodeBehaviour.model_validate(updated.model_dump())
        return await get_state(x_admin_token)

    @app.post("/admin/reset")
    async def reset(x_admin_token: str | None = Header(default=None)):
        check_admin(x_admin_token)
        state["behaviour"] = initial.model_copy()
        return await get_state(x_admin_token)

    return app


app = create_mock_app(
    node_name=os.getenv("NODE_NAME", socket.gethostname()),
    kv_capacity_mb=int(os.getenv("KV_CAPACITY_MB", "8192")),
    failure_rate=float(os.getenv("FAILURE_RATE", "0.0")),
    active_requests_base=int(os.getenv("ACTIVE_REQUESTS_BASE", "0")),
    kv_used_mb_base=int(os.getenv("KV_USED_MB_BASE", "1024")),
    admin_token=os.getenv("MOCK_ADMIN_TOKEN") or None,
)
