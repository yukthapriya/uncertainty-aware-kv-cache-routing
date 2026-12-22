from __future__ import annotations

import os
import random
import socket
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ.setdefault("KVROUTE_NO_AUTO_APP", "1")  # don't build the module-level app on import
os.environ.setdefault("KVROUTE_SERVE_FRONTEND", "false")

from kv_router.config import load_config  # noqa: E402
from kv_router.router import create_app  # noqa: E402
from mock_node import create_mock_app  # noqa: E402

RUST_BIN = ROOT / "rust_scorer" / "target" / "release" / "rust_scorer"


class MultiASGITransport(httpx.AsyncBaseTransport):
    """Dispatch requests by host:port to in-process ASGI apps; anything else
    goes to the real network (used for the real Rust scorer process)."""

    def __init__(self) -> None:
        self.apps: dict[str, httpx.ASGITransport] = {}
        self.network = httpx.AsyncHTTPTransport()

    def mount(self, hostport: str, app) -> None:
        self.apps[hostport] = httpx.ASGITransport(app=app)

    async def handle_async_request(self, request: httpx.Request) -> httpx.Response:
        key = f"{request.url.host}:{request.url.port}"
        if key in self.apps:
            return await self.apps[key].handle_async_request(request)
        return await self.network.handle_async_request(request)


NODE_URLS = ["http://node1.test:8101", "http://node2.test:8102", "http://node3.test:8103"]


def build_stack(tmp_path, *, rust_url: str | None = None, rust_enabled: bool = False, node_overrides=None,
                admin_token: str | None = None, extra: dict | None = None, backend: str = "mock",
                api_token: str | None = None):
    """Return (app, transport, mock_apps) with deterministic mock nodes."""
    for var in ("KVROUTE_ADMIN_TOKEN", "KVROUTE_API_TOKEN", "KVROUTE_ALLOWED_HOSTS", "KVROUTE_REQUIRE_AUTH",
                "KVROUTE_TRUSTED_PROXIES", "KVROUTE_MAX_INFLIGHT", "KVROUTE_RUST_ON_FAILURE"):
        os.environ.pop(var, None)
    if admin_token:
        os.environ["KVROUTE_ADMIN_TOKEN"] = admin_token
    if api_token:
        os.environ["KVROUTE_API_TOKEN"] = api_token
    overrides = {
        "nodes": [{"url": u, "name": f"node{i + 1}", "backend": backend} for i, u in enumerate(NODE_URLS)],
        "rust_scorer": {"enabled": rust_enabled, "url": rust_url or "http://127.0.0.1:1/score", "timeout_s": 1.0},
        "polling": {"interval_s": 1, "stale_after_s": 30, "degrade_duration_s": 15},
        "storage": {"db_path": str(tmp_path / "test.db")},
        "security": {"allowed_hosts": ["router.test", "testserver", "localhost", "127.0.0.1"]},
        "benchmark": {"router_url": "http://router.test:8000", "max_requests": 200, "max_concurrency": 16},
        **(extra or {}),
    }
    os.environ.pop("KVROUTE_RUST_SCORER_ENABLED", None)
    os.environ.pop("KVROUTE_NODES", None)
    cfg = load_config(overrides=overrides)
    transport = MultiASGITransport()
    defaults = [
        dict(kv_used_mb_base=1000, active_requests_base=1),
        dict(kv_used_mb_base=3000, active_requests_base=4),
        dict(kv_used_mb_base=6000, active_requests_base=8),
    ]
    mocks = []
    for i, url in enumerate(NODE_URLS):
        params = {**defaults[i], **((node_overrides or {}).get(i, {}))}
        mock = create_mock_app(f"node{i + 1}", latency_min_ms=1, latency_max_ms=3, rng=random.Random(i), **params)
        mocks.append(mock)
        transport.mount(url.split("//")[1], mock)
    app = create_app(cfg, transport=transport, start_background=False)
    transport.mount("router.test:8000", app)
    return app, transport, mocks


import pytest_asyncio


@pytest_asyncio.fixture
async def stack(tmp_path):
    app, transport, mocks = build_stack(tmp_path)
    async with httpx.AsyncClient(transport=transport, base_url="http://router.test:8000") as client:
        # deterministic metrics for assertions
        for i in range(1, 4):
            r = await client.patch(f"/api/simulation/nodes/node{i}", json={"jitter": False, "refresh": False})
            assert r.status_code == 200, r.text
        await app.state.registry.refresh_all()
        client.app = app  # type: ignore[attr-defined]
        yield client


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture(scope="session")
def rust_scorer():
    if not RUST_BIN.exists():
        pytest.skip("Rust scorer binary not built (cd rust_scorer && cargo build --release)")
    port = _free_port()
    proc = subprocess.Popen([str(RUST_BIN)], env={**os.environ, "RUST_SCORER_PORT": str(port)},
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    base = f"http://127.0.0.1:{port}"
    for _ in range(100):
        try:
            if httpx.get(f"{base}/health", timeout=0.2).status_code == 200:
                break
        except httpx.HTTPError:
            time.sleep(0.05)
    else:
        proc.kill()
        pytest.fail("Rust scorer did not start")
    yield base
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()
