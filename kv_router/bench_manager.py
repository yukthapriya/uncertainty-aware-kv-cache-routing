"""Background benchmark runs triggered from the API."""
from __future__ import annotations

import asyncio
import logging
import time
import uuid
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field, model_validator

from kv_router.benchmarking import WORKLOADS, run_strategy
from kv_router.events import EventBus
from kv_router.simulation import NodeBehaviourPatch, SimulationController, SimulationDisabled
from kv_router.store import Store

logger = logging.getLogger(__name__)


class FailureCondition(BaseModel):
    node_url: str
    mode: Literal["failure_rate", "down"] = "failure_rate"
    failure_rate: float = Field(default=0.5, ge=0.0, le=1.0)


class BenchmarkConfig(BaseModel):
    strategies: list[Literal["kv_aware", "least_loaded", "round_robin"]] = Field(
        default_factory=lambda: ["kv_aware", "least_loaded", "round_robin"], min_length=1
    )
    requests: int = Field(default=30, ge=1, le=2000)
    concurrency: int = Field(default=4, ge=1, le=64)
    workload: str = "default"
    failure: FailureCondition | None = None
    # Clear router-side degrade windows and re-poll nodes before each strategy
    # so one strategy's failures don't penalise the next one.
    isolate_strategies: bool = True
    label: str | None = Field(default=None, max_length=80)

    @model_validator(mode="after")
    def _check(self):
        if self.workload not in WORKLOADS:
            raise ValueError(f"unknown workload {self.workload!r}; choose from {sorted(WORKLOADS)}")
        if len(set(self.strategies)) != len(self.strategies):
            raise ValueError("strategies must be unique")
        return self


class BenchmarkBusy(Exception):
    pass


class BenchmarkManager:
    def __init__(
        self,
        store: Store,
        events: EventBus,
        router_url: str,
        backend_mode: str,
        simulation: SimulationController,
        limits: dict[str, Any],
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.store = store
        self.events = events
        self.request_headers: dict[str, str] = {}
        self.router_url = router_url
        self.backend_mode = backend_mode
        self.simulation = simulation
        self.max_requests = int(limits.get("max_requests", 500))
        self.max_concurrency = int(limits.get("max_concurrency", 32))
        self.transport = transport
        self.current: dict[str, Any] | None = None
        self._task: asyncio.Task | None = None
        self._cancel = asyncio.Event()

    def validate_limits(self, cfg: BenchmarkConfig) -> None:
        if cfg.requests > self.max_requests:
            raise ValueError(f"requests must be <= {self.max_requests}")
        if cfg.concurrency > self.max_concurrency:
            raise ValueError(f"concurrency must be <= {self.max_concurrency}")
        if cfg.failure is not None:
            self.simulation._guard(cfg.failure.node_url)

    def start(self, cfg: BenchmarkConfig) -> dict[str, Any]:
        if self._task and not self._task.done():
            raise BenchmarkBusy("A benchmark is already running")
        self.validate_limits(cfg)
        run = {
            "run_id": str(uuid.uuid4()),
            "created_ts": time.time(),
            "status": "running",
            "backend": self.backend_mode,
            "config": cfg.model_dump(),
            "results": None,
            "error": None,
            "progress": {"strategy": None, "completed": 0, "total": cfg.requests * len(cfg.strategies)},
        }
        self.current = run
        self._cancel = asyncio.Event()
        self.store.save_benchmark(run)
        self.events.publish("benchmark.started", {"run_id": run["run_id"], "config": run["config"], "backend": run["backend"]})
        self._task = asyncio.create_task(self._run(run, cfg))
        return run

    def cancel(self) -> bool:
        if self._task and not self._task.done():
            self._cancel.set()
            return True
        return False

    async def wait(self) -> None:
        if self._task:
            await self._task

    async def shutdown(self, timeout_s: float = 10.0) -> None:
        """Cancel a running benchmark and wait for its cleanup (node restore, DB write)."""
        if not self._task or self._task.done():
            return
        self._cancel.set()
        try:
            await asyncio.wait_for(asyncio.shield(self._task), timeout_s)
        except (asyncio.TimeoutError, Exception):
            self._task.cancel()
            try:
                await self._task
            except BaseException:
                pass

    async def _run(self, run: dict[str, Any], cfg: BenchmarkConfig) -> None:
        previous_behaviour = None
        try:
            if cfg.failure is not None:
                state = await self.simulation.node_state(cfg.failure.node_url)
                previous_behaviour = state.get("behaviour")
                if previous_behaviour is None:
                    # Without the current state we could not restore the node afterwards.
                    raise RuntimeError(f"cannot read current state of {cfg.failure.node_url}; failure condition not applied")
                patch = (
                    NodeBehaviourPatch(down=True)
                    if cfg.failure.mode == "down"
                    else NodeBehaviourPatch(failure_rate=cfg.failure.failure_rate)
                )
                await self.simulation.patch_node(cfg.failure.node_url, patch)

            results: dict[str, Any] = {}
            done_before = 0
            last_emit = 0.0
            async with httpx.AsyncClient(timeout=30.0, transport=self.transport) as client:
                for strategy in cfg.strategies:
                    if self._cancel.is_set():
                        break
                    if cfg.isolate_strategies:
                        self.simulation.registry.clear_degraded()
                        await self.simulation.registry.refresh_all()

                    async def progress(p: dict[str, Any], _base=done_before) -> None:
                        nonlocal last_emit
                        run["progress"] = {"strategy": p["strategy"], "completed": _base + p["completed"], "total": run["progress"]["total"]}
                        now = time.monotonic()
                        if now - last_emit > 0.25 or p["completed"] == p["total"]:
                            last_emit = now
                            self.events.publish("benchmark.progress", {"run_id": run["run_id"], **run["progress"]})

                    res = await run_strategy(
                        client, self.router_url, strategy, cfg.requests, cfg.concurrency, cfg.workload, progress,
                        headers={**self.request_headers, "X-KVRoute-Source": "benchmark"}, cancel=self._cancel,
                    )
                    res.pop("records", None)
                    results[strategy] = res
                    done_before += cfg.requests
                    self.events.publish("benchmark.strategy_completed", {"run_id": run["run_id"], "strategy": strategy, "result": res})

            run["results"] = results
            run["status"] = "cancelled" if self._cancel.is_set() else "completed"
        except SimulationDisabled as exc:
            run["status"], run["error"] = "failed", str(exc)
        except Exception as exc:
            logger.exception("Benchmark %s failed", run["run_id"])
            run["status"], run["error"] = "failed", str(exc) or exc.__class__.__name__
        finally:
            if cfg.failure is not None and previous_behaviour is not None:
                try:
                    restore = {k: previous_behaviour[k] for k in ("down", "failure_rate") if k in previous_behaviour}
                    await self.simulation.patch_node(cfg.failure.node_url, NodeBehaviourPatch(**restore))
                except Exception:
                    logger.exception("Failed to restore node after benchmark")
            run["finished_ts"] = time.time()
            self.store.save_benchmark(run)
            self.events.publish(
                "benchmark.completed",
                {"run_id": run["run_id"], "status": run["status"], "error": run["error"], "results": run["results"]},
            )
