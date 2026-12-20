"""KVRoute router: FastAPI application.

Original contracts preserved:  POST /generate, GET /health, GET /metrics/router
Platform API:                  /api/*   (see README "API")
Live events:                   WS /ws/events
"""
from __future__ import annotations

import asyncio
import contextlib
import hmac
import logging
import os
import time
import uuid
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import httpx
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, model_validator

from kv_router.backends import build_backends
from kv_router.bench_manager import BenchmarkBusy, BenchmarkConfig, BenchmarkManager
from kv_router.benchmarking import WORKLOADS
from kv_router.config import AppConfig, load_config
from kv_router.engine import RoutingEngine, RoutingFailure
from kv_router.events import EventBus
from kv_router.logging_utils import configure_logging
from kv_router.metrics import RouterMetrics
from kv_router.models import GenerateRequest, GenerateResponse, RoutingStrategy, RoutingWeights
from kv_router.node_registry import NodeRegistry
from kv_router.simulation import BurstRequest, NodeBehaviourPatch, SimulationController, SimulationDisabled
from kv_router.store import Store
from kv_router.uncertainty import build_uncertainty_estimator

configure_logging()
logging.getLogger("httpx").setLevel(logging.WARNING)
logger = logging.getLogger("kv_router")

ROUTING_EVENT_TYPES = {
    "request.completed", "request.failed", "request.fallback", "node.health_changed", "rust.status_changed",
    "simulation.node_updated", "simulation.reset", "simulation.burst_completed", "benchmark.started",
    "benchmark.completed", "config.updated",
}


class ConfigPatch(BaseModel):
    default_strategy: RoutingStrategy | None = None
    rust_enabled: bool | None = None
    weights: RoutingWeights | None = None
    polling_interval_s: float | None = Field(default=None, ge=0.5, le=60)
    stale_after_s: float | None = Field(default=None, ge=1, le=600)
    degrade_duration_s: float | None = Field(default=None, ge=0, le=600)
    forward_timeout_s: float | None = Field(default=None, ge=0.5, le=300)
    max_active_requests: int | None = Field(default=None, ge=1, le=100_000)

    @model_validator(mode="after")
    def _check(self):
        if self.polling_interval_s is not None and self.stale_after_s is not None:
            if self.stale_after_s <= self.polling_interval_s:
                raise ValueError("stale_after_s must be greater than polling_interval_s")
        return self


class InjectFailure(BaseModel):
    failure_rate: float = Field(default=1.0, ge=0.0, le=1.0)


class ResetBody(BaseModel):
    clear_metrics: bool = False


def create_app(
    config: AppConfig | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    start_background: bool = True,
) -> FastAPI:
    cfg = config or load_config()
    raw = cfg.raw

    events = EventBus()
    metrics = RouterMetrics()
    store = Store(cfg.db_path)
    backends = build_backends(raw["router"]["vllm_generate_path"])
    estimator = build_uncertainty_estimator(raw)
    client = httpx.AsyncClient(transport=transport, limits=httpx.Limits(max_connections=200, max_keepalive_connections=50))

    registry = NodeRegistry(
        nodes=cfg.nodes,
        interval_s=raw["polling"]["interval_s"],
        stale_after_s=raw["polling"]["stale_after_s"],
        degrade_duration_s=raw["polling"]["degrade_duration_s"],
        timeout_s=raw["timeouts"]["metrics_request_timeout_s"],
        backends=backends,
        client=client,
        on_event=events.publish,
    )
    engine = RoutingEngine(cfg, registry, metrics, events, store, estimator, backends, client)
    simulation = SimulationController(registry, engine, events, client, cfg.simulation_enabled, os.getenv("MOCK_ADMIN_TOKEN"))
    benchmarks = BenchmarkManager(
        store, events, cfg.self_url, cfg.backend_mode, simulation, raw.get("benchmark", {}), transport=transport
    )

    @contextlib.asynccontextmanager
    async def lifespan(_app: FastAPI):
        if start_background:
            await registry.start()
            await engine.start()
        logger.info("KVRoute router started", extra={"fields": {"nodes": [n.url for n in cfg.nodes], "backend": cfg.backend_mode}})
        try:
            yield
        finally:
            await benchmarks.shutdown()
            await engine.stop()
            await registry.stop()
            await client.aclose()
            store.close()

    app = FastAPI(title="KVRoute — Uncertainty-Aware Inference Router", version="2.0.0", lifespan=lifespan)
    app.state.config = cfg
    app.state.engine = engine
    app.state.registry = registry
    app.state.metrics = metrics
    app.state.events = events
    app.state.store = store
    app.state.simulation = simulation
    app.state.benchmarks = benchmarks

    if cfg.cors_origins:
        app.add_middleware(CORSMiddleware, allow_origins=cfg.cors_origins, allow_methods=["*"], allow_headers=["*"])

    allowed_origins = set(cfg.cors_origins)

    def cross_site(headers) -> bool:
        """True when a browser sent this request from a page on another host.

        Hostnames are compared without ports, so the Vite dev server and the
        nginx frontend (same host, different port) keep working. Origins listed
        in KVROUTE_CORS_ORIGINS are always allowed.
        """
        origin = headers.get("origin")
        if not origin or origin in allowed_origins:
            return False
        host = (headers.get("host") or "").rsplit(":", 1)[0].strip("[]").lower()
        return (urlsplit(origin).hostname or "").lower() != host

    @app.middleware("http")
    async def request_context(request: Request, call_next):
        if request.method in {"POST", "PUT", "PATCH", "DELETE"} and cross_site(request.headers):
            # Blocks cross-site form/fetch "simple" requests (CSRF) against
            # /generate, simulation and benchmark endpoints.
            return JSONResponse(status_code=403, content={"detail": {"message": "cross-origin request rejected"}})
        # The request id is always server-generated: it is the primary key of the
        # stored trace, so a client-supplied value must not be able to overwrite one.
        rid = str(uuid.uuid4())
        client_rid = (request.headers.get("x-request-id") or "")[:128] or None
        request.state.request_id = rid
        started = time.perf_counter()
        response = await call_next(request)
        response.headers["X-Request-ID"] = rid
        if not request.url.path.startswith("/assets"):
            logger.info(
                "http_request",
                extra={"fields": {
                    "request_id": rid, "client_request_id": client_rid, "method": request.method, "path": request.url.path,
                    "status": response.status_code, "duration_ms": round((time.perf_counter() - started) * 1000, 3),
                }},
            )
        return response

    def require_admin(x_admin_token: str | None = Header(default=None)) -> None:
        if cfg.admin_token and not hmac.compare_digest((x_admin_token or "").encode(), cfg.admin_token.encode()):
            raise HTTPException(status_code=401, detail={"message": "admin token required for this action"})

    def node_by_id(node_id: str) -> str:
        for url, spec in registry.specs.items():
            if node_id in (spec.name, url):
                return url
        raise HTTPException(status_code=404, detail={"message": f"unknown node {node_id!r}"})

    def max_active() -> int:
        return int(raw["router"]["max_active_requests"])

    # ================================================================
    # Original endpoints (contracts preserved)
    # ================================================================
    @app.get("/health")
    async def health():
        states = registry.get_states()
        return {
            "status": "ok",
            "node_count": len(states),
            "healthy_node_count": sum(1 for s in states if s.healthy),
            "weights": engine.weights.model_dump(),
            "rust_scorer": raw.get("rust_scorer", {}),
            "router_metrics": metrics.snapshot().model_dump(),
            "last_known_metrics": [s.model_dump() for s in states],
            "backend_mode": cfg.backend_mode,
        }

    @app.get("/metrics/router")
    async def router_metrics():
        return metrics.snapshot().model_dump()

    @app.post("/generate", response_model=GenerateResponse)
    async def generate(request: GenerateRequest, http_request: Request):
        source = http_request.headers.get("x-kvroute-source", "api")
        if source not in {"api", "benchmark", "playground", "simulation", "scenario"}:
            source = "api"
        try:
            return await engine.route(request, source=source, request_id=http_request.state.request_id)
        except RoutingFailure as f:
            raise HTTPException(status_code=f.status_code, detail={"message": f.message, "request_id": f.request_id})

    # ================================================================
    # Observability
    # ================================================================
    def overview_payload() -> dict[str, Any]:
        nodes = registry.describe_all(max_active())
        snap = metrics.snapshot()
        by_status: dict[str, int] = {}
        for n in nodes:
            by_status[n["status"]] = by_status.get(n["status"], 0) + 1
        utils = [n["kv_utilization"] for n in nodes if n["kv_utilization"] is not None and n["status"] == "healthy"]
        attempted = snap.requests_total + snap.requests_failed
        return {
            "generated_ts": time.time(),
            "backend_mode": cfg.backend_mode,
            "simulation_enabled": simulation.enabled,
            "default_strategy": raw["router"]["default_strategy"],
            "router": {
                **snap.model_dump(),
                "requests_attempted": attempted,
                "requests_succeeded": snap.requests_total,
                "success_rate": (snap.requests_total / attempted) if attempted else None,
                "active_requests": metrics.active_requests,
                "fallback_requests": metrics.fallback_requests,
                "latency_percentiles": metrics.latency_percentiles(),
            },
            "strategy_distribution": dict(metrics.per_strategy),
            "scorer_distribution": dict(metrics.per_scorer),
            "rust_fallbacks": metrics.rust_fallbacks,
            "rust": engine.rust.as_dict(engine.rust_enabled, engine.rust_url),
            "cluster": {
                "total": len(nodes),
                "healthy": by_status.get("healthy", 0),
                "unhealthy": len(nodes) - by_status.get("healthy", 0),
                "by_status": by_status,
                "mean_kv_utilization": (sum(utils) / len(utils)) if utils else None,
                "last_poll_ts": registry.last_poll_ts,
            },
            "nodes": nodes,
            "timeseries": metrics.timeseries(),
            "recent_events": events.recent(limit=40, types=ROUTING_EVENT_TYPES),
            "ws_clients": events.subscriber_count,
            "last_event_seq": events.last_seq,
        }

    @app.get("/api/overview")
    async def overview():
        return overview_payload()

    @app.get("/api/events")
    async def recent_events(after: int = Query(0, ge=0), limit: int = Query(200, ge=1, le=500)):
        return {"events": events.recent(after_seq=after, limit=limit), "last_seq": events.last_seq}

    # ----- nodes ------------------------------------------------------
    @app.get("/api/nodes")
    async def list_nodes():
        return {"nodes": registry.describe_all(max_active()), "last_poll_ts": registry.last_poll_ts}

    @app.get("/api/nodes/{node_id}")
    async def node_detail(node_id: str):
        url = node_by_id(node_id)
        registry.get_states()
        spec = registry.specs[url]
        detail = registry.describe(url, max_active())
        detail["config"] = {
            "url": url, "name": spec.name, "backend": spec.backend, "model": spec.model,
            "poll_interval_s": registry.interval_s, "stale_after_s": registry.stale_after_s,
            "degrade_duration_s": registry.degrade_duration_s,
        }
        detail["kv_history"] = list(registry.history[url])
        detail["recent_requests"] = store.node_request_history(url, limit=25)
        if simulation.enabled and spec.backend == "mock":
            detail["simulation"] = await simulation.node_state(url)
        return detail

    @app.get("/api/nodes/{node_id}/health")
    async def node_health(node_id: str, refresh: bool = False):
        url = node_by_id(node_id)
        if refresh:
            await registry.refresh_all()
        d = registry.describe(url, max_active())
        return {k: d[k] for k in ("url", "name", "status", "status_since", "healthy", "stale", "last_error", "last_updated_ts", "degraded_until")}

    @app.get("/api/nodes/{node_id}/metrics")
    async def node_metrics(node_id: str):
        url = node_by_id(node_id)
        d = registry.describe(url, max_active())
        return {"url": url, "metrics": d["metrics"], "kv_utilization": d["kv_utilization"], "history": list(registry.history[url])}

    # ----- routing ----------------------------------------------------
    @app.post("/api/routing/preview")
    async def routing_preview(request: GenerateRequest):
        return await engine.preview(request)

    @app.get("/api/routing/decisions")
    async def routing_decisions(limit: int = Query(20, ge=1, le=100), strategy: RoutingStrategy | None = None):
        items, _ = store.list_requests(limit=limit, strategy=strategy)
        out = []
        for it in items:
            t = store.get_request(it["request_id"]) or {}
            out.append({**it, "routing_scores": t.get("routing_scores", []), "scoring": t.get("scoring"),
                        "attempts": t.get("attempts", []), "explanation": t.get("explanation", []),
                        "round_robin_index": t.get("round_robin_index"), "weights": t.get("weights")})
        return {"decisions": out}

    # ----- request history --------------------------------------------
    @app.get("/api/requests")
    async def list_requests(
        limit: int = Query(50, ge=1, le=500),
        offset: int = Query(0, ge=0),
        strategy: RoutingStrategy | None = None,
        node: str | None = None,
        status: str | None = Query(None, pattern="^(success|failed)$"),
        source: str | None = None,
        since: float | None = Query(None, description="unix timestamp"),
        q: str | None = Query(None, max_length=200),
    ):
        node_url = node_by_id(node) if node else None
        items, total = store.list_requests(
            limit=limit, offset=offset, strategy=strategy, node=node_url, status=status, source=source, since_ts=since, search=q
        )
        return {"items": items, "total": total, "limit": limit, "offset": offset}

    @app.get("/api/requests/{request_id}")
    async def request_detail(request_id: str):
        trace = store.get_request(request_id)
        if trace is None:
            raise HTTPException(status_code=404, detail={"message": "request not found"})
        return trace

    @app.delete("/api/requests", dependencies=[Depends(require_admin)])
    async def clear_requests():
        store.clear_requests()
        return {"cleared": True}

    # ----- Rust scorer -------------------------------------------------
    @app.get("/api/rust/health")
    async def rust_health():
        return await engine.check_rust_health()

    # ================================================================
    # Failure simulation (mock only)
    # ================================================================
    async def sim_call(coro):
        try:
            return await coro
        except SimulationDisabled as exc:
            raise HTTPException(status_code=403, detail={"message": str(exc)})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail={"message": f"unknown node {exc}"})
        except httpx.HTTPError as exc:
            raise HTTPException(status_code=502, detail={"message": f"mock node admin API unreachable: {exc}"})

    @app.get("/api/simulation")
    async def simulation_state():
        if not simulation.enabled:
            return {"enabled": False, "backend_mode": cfg.backend_mode, "nodes": []}
        return {"enabled": True, "backend_mode": cfg.backend_mode, "nodes": await simulation.all_states()}

    @app.patch("/api/simulation/nodes/{node_id}", dependencies=[Depends(require_admin)])
    async def simulation_patch(node_id: str, patch: NodeBehaviourPatch):
        return await sim_call(simulation.patch_node(node_by_id(node_id), patch))

    @app.post("/api/simulation/nodes/{node_id}/disable", dependencies=[Depends(require_admin)])
    async def simulation_disable(node_id: str, refresh: bool = True):
        return await sim_call(simulation.patch_node(node_by_id(node_id), NodeBehaviourPatch(down=True, refresh=refresh)))

    @app.post("/api/simulation/nodes/{node_id}/restore", dependencies=[Depends(require_admin)])
    async def simulation_restore(node_id: str):
        return await sim_call(
            simulation.patch_node(node_by_id(node_id), NodeBehaviourPatch(down=False, failure_rate=0.0))
        )

    @app.post("/api/simulation/nodes/{node_id}/inject-failure", dependencies=[Depends(require_admin)])
    async def simulation_inject(node_id: str, body: InjectFailure):
        return await sim_call(simulation.patch_node(node_by_id(node_id), NodeBehaviourPatch(failure_rate=body.failure_rate)))

    @app.post("/api/simulation/reset", dependencies=[Depends(require_admin)])
    async def simulation_reset(body: ResetBody | None = None):
        return await sim_call(simulation.reset(clear_metrics=bool(body and body.clear_metrics)))

    @app.post("/api/simulation/burst", dependencies=[Depends(require_admin)])
    async def simulation_burst(body: BurstRequest):
        return await sim_call(simulation.burst(body))

    # ================================================================
    # Benchmarks
    # ================================================================
    @app.get("/api/benchmarks/workloads")
    async def benchmark_workloads():
        return {
            "workloads": [{"id": k, "label": v["label"], "description": v["description"], "prompt_count": len(v["prompts"]),
                           "sessions": v["sessions"]} for k, v in WORKLOADS.items()],
            "limits": {"max_requests": benchmarks.max_requests, "max_concurrency": benchmarks.max_concurrency},
            "backend": cfg.backend_mode,
            "failure_injection_available": simulation.enabled,
        }

    @app.post("/api/benchmarks", status_code=202, dependencies=[Depends(require_admin)])
    async def start_benchmark(body: BenchmarkConfig):
        try:
            run = benchmarks.start(body)
        except BenchmarkBusy as exc:
            raise HTTPException(status_code=409, detail={"message": str(exc)})
        except SimulationDisabled as exc:
            raise HTTPException(status_code=403, detail={"message": str(exc)})
        except KeyError as exc:
            raise HTTPException(status_code=404, detail={"message": f"unknown node {exc}"})
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"message": str(exc)})
        return run

    @app.get("/api/benchmarks")
    async def list_benchmarks(limit: int = Query(30, ge=1, le=200)):
        return {"runs": store.list_benchmarks(limit), "current": benchmarks.current}

    @app.get("/api/benchmarks/current")
    async def current_benchmark():
        return {"current": benchmarks.current}

    @app.post("/api/benchmarks/cancel", dependencies=[Depends(require_admin)])
    async def cancel_benchmark():
        return {"cancelled": benchmarks.cancel()}

    @app.get("/api/benchmarks/{run_id}")
    async def get_benchmark(run_id: str):
        run = store.get_benchmark(run_id)
        if run is None:
            raise HTTPException(status_code=404, detail={"message": "benchmark run not found"})
        return run

    # ================================================================
    # Configuration
    # ================================================================
    def config_payload() -> dict[str, Any]:
        rust = raw["rust_scorer"]
        return {
            "backend_mode": cfg.backend_mode,
            "simulation_enabled": simulation.enabled,
            "admin_token_required": bool(cfg.admin_token),
            "router": {
                "default_strategy": raw["router"]["default_strategy"],
                "max_active_requests": raw["router"]["max_active_requests"],
                "generate_path": raw["router"]["vllm_generate_path"],
            },
            "weights": engine.weights.model_dump(),
            "polling": {
                "interval_s": registry.interval_s,
                "stale_after_s": registry.stale_after_s,
                "degrade_duration_s": registry.degrade_duration_s,
                "metrics_timeout_s": registry.timeout_s,
            },
            "timeouts": {
                "forward_request_timeout_s": raw["timeouts"]["forward_request_timeout_s"],
                "rust_scorer_timeout_s": rust.get("timeout_s"),
            },
            "rust_scorer": engine.rust.as_dict(engine.rust_enabled, rust.get("url")),
            "uncertainty_estimator": raw.get("uncertainty_estimator", {}),
            "nodes": [{"name": s.name, "url": s.url, "backend": s.backend, "model": s.model} for s in cfg.nodes],
            "storage": {"engine": "sqlite", "path": os.path.basename(cfg.db_path)},
            "benchmark": {"router_url": cfg.self_url, **{k: v for k, v in raw.get("benchmark", {}).items() if k != "router_url"}},
            "websocket": {"path": "/ws/events", "clients": events.subscriber_count},
        }

    @app.get("/api/config")
    async def get_config():
        return config_payload()

    @app.patch("/api/config", dependencies=[Depends(require_admin)])
    async def patch_config(patch: ConfigPatch):
        interval = patch.polling_interval_s if patch.polling_interval_s is not None else registry.interval_s
        stale = patch.stale_after_s if patch.stale_after_s is not None else registry.stale_after_s
        if stale <= interval:
            raise HTTPException(status_code=422, detail={"message": "stale_after_s must be greater than polling_interval_s"})
        changed: dict[str, Any] = {}
        if patch.default_strategy is not None:
            raw["router"]["default_strategy"] = patch.default_strategy
            changed["default_strategy"] = patch.default_strategy
        if patch.rust_enabled is not None:
            raw["rust_scorer"]["enabled"] = patch.rust_enabled
            changed["rust_enabled"] = patch.rust_enabled
        if patch.weights is not None:
            engine.weights = patch.weights
            raw["scoring"] = patch.weights.model_dump()
            changed["weights"] = patch.weights.model_dump()
        if patch.polling_interval_s is not None:
            registry.interval_s = raw["polling"]["interval_s"] = patch.polling_interval_s
            changed["polling_interval_s"] = patch.polling_interval_s
        if patch.stale_after_s is not None:
            registry.stale_after_s = raw["polling"]["stale_after_s"] = patch.stale_after_s
            changed["stale_after_s"] = patch.stale_after_s
        if patch.degrade_duration_s is not None:
            registry.degrade_duration_s = raw["polling"]["degrade_duration_s"] = patch.degrade_duration_s
            changed["degrade_duration_s"] = patch.degrade_duration_s
        if patch.forward_timeout_s is not None:
            raw["timeouts"]["forward_request_timeout_s"] = patch.forward_timeout_s
            changed["forward_timeout_s"] = patch.forward_timeout_s
        if patch.max_active_requests is not None:
            raw["router"]["max_active_requests"] = patch.max_active_requests
            changed["max_active_requests"] = patch.max_active_requests
        if "rust_enabled" in changed:
            await engine.check_rust_health()
        events.publish("config.updated", {"changed": changed})
        return config_payload()

    # ================================================================
    # WebSocket
    # ================================================================
    @app.websocket("/ws/events")
    async def ws_events(ws: WebSocket, after: int = 0):
        if cross_site(ws.headers):
            await ws.close(code=1008)
            return
        await ws.accept()
        queue = events.subscribe()
        try:
            await ws.send_json({"type": "hello", "seq": events.last_seq, "ts": time.time(), "data": overview_payload()})
            if after:
                for e in events.recent(after_seq=after, limit=500):
                    await ws.send_json(e)
            while True:
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15.0)
                    await ws.send_json(event)
                except asyncio.TimeoutError:
                    if not events.is_subscribed(queue):
                        await ws.close(code=1013)  # dropped as slow consumer; client resyncs
                        return
                    await ws.send_json({"type": "ping", "seq": events.last_seq, "ts": time.time(), "data": {}})
        except WebSocketDisconnect:
            pass
        except Exception:
            logger.debug("websocket closed", exc_info=True)
        finally:
            events.unsubscribe(queue)

    # ================================================================
    # Error shape for validation errors on /api
    # ================================================================
    @app.exception_handler(HTTPException)
    async def http_exc(request: Request, exc: HTTPException):
        detail = exc.detail
        if isinstance(detail, dict):
            detail = {**detail, "request_id": detail.get("request_id") or getattr(request.state, "request_id", None)}
        return JSONResponse(status_code=exc.status_code, content={"detail": detail}, headers=exc.headers)

    # ================================================================
    # Optional: serve the built frontend from the same origin
    # ================================================================
    dist = Path(os.getenv("KVROUTE_FRONTEND_DIST", Path(__file__).resolve().parent.parent / "frontend" / "dist"))
    if os.getenv("KVROUTE_SERVE_FRONTEND", "true").lower() == "true" and (dist / "index.html").exists():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

        @app.get("/{full_path:path}", include_in_schema=False)
        async def spa(full_path: str):
            if full_path.startswith(("api/", "ws/")):
                raise HTTPException(status_code=404, detail={"message": "not found"})
            candidate = dist / full_path
            if full_path and candidate.is_file() and dist in candidate.resolve().parents:
                return FileResponse(candidate)
            return FileResponse(dist / "index.html")

    return app


# Module-level app for `uvicorn kv_router.router:app` (unchanged entrypoint).
app = create_app() if os.getenv("KVROUTE_NO_AUTO_APP") != "1" else None  # type: ignore[assignment]
