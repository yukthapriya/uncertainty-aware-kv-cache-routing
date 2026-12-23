"""Python <-> Rust scorer integration, using the real compiled binary."""
import contextlib

import httpx
import pytest
from fastapi import FastAPI

from tests.conftest import build_stack


async def make_client(tmp_path, rust_url, enabled=True):
    app, transport, _ = build_stack(tmp_path, rust_url=rust_url, rust_enabled=enabled)
    client = httpx.AsyncClient(transport=transport, base_url="http://router.test:8000")
    for i in range(1, 4):
        await client.patch(f"/api/simulation/nodes/node{i}", json={"jitter": False, "refresh": False})
    await app.state.registry.refresh_all()
    client.app = app
    return client


async def test_rust_health_and_validation(rust_scorer):
    async with httpx.AsyncClient() as c:
        h = (await c.get(f"{rust_scorer}/health")).json()
        assert h["status"] == "ok" and h["service"] == "rust_scorer"
        bad = await c.post(f"{rust_scorer}/score", json={"uncertainty": 2.0, "max_active_requests": 16,
                                                          "weights": {"alpha": 1, "beta": 1, "gamma": 1, "delta": 1}, "nodes": []})
        assert bad.status_code == 400 and "uncertainty" in bad.json()["error"]
        malformed = await c.post(f"{rust_scorer}/score", json={"nodes": "nope"})
        assert malformed.status_code == 400
        # backward compatible: original request shape (no affinity fields) still works
        ok = await c.post(f"{rust_scorer}/score", json={
            "uncertainty": 0.3, "max_active_requests": 16, "weights": {"alpha": 1, "beta": 0.25, "gamma": 1, "delta": 2},
            "nodes": [{"node_url": "a", "kv_used_mb": 100, "kv_capacity_mb": 1000, "active_requests": 1, "healthy": True, "stale": False}]})
        assert ok.status_code == 200 and ok.json()["ranked_nodes"][0]["prefix_affinity"] == 0.0


async def test_kv_aware_uses_rust_and_matches_python(tmp_path, rust_scorer):
    client = await make_client(tmp_path, f"{rust_scorer}/score")
    async with contextlib.aclosing(client):
        body = {"prompt": "Explain KV cache routing", "session_id": "abc", "routing_strategy": "kv_aware", "temperature": 0.6}
        rust = (await client.post("/api/routing/preview", json=body)).json()
        assert rust["scoring"]["scorer"] == "rust" and rust["scoring"]["rust_error"] is None
        await client.patch("/api/config", json={"rust_enabled": False})
        py = (await client.post("/api/routing/preview", json=body)).json()
        assert py["scoring"]["scorer"] == "python" and py["scoring"]["rust_attempted"] is False
        assert [r["node_url"] for r in rust["routing_scores"]] == [r["node_url"] for r in py["routing_scores"]]
        for a, b in zip(rust["routing_scores"], py["routing_scores"]):
            assert a["score"] == pytest.approx(b["score"], abs=1e-9)
            for k, v in b["contributions"].items():
                assert a["contributions"][k] == pytest.approx(v, abs=1e-9)
        await client.patch("/api/config", json={"rust_enabled": True})
        d = (await client.post("/generate", json=body)).json()
        assert d["scoring"]["scorer"] == "rust"
        health = (await client.get("/api/rust/health")).json()
        assert health["status"] == "up" and health["calls_ok"] >= 2


async def test_rust_unreachable_falls_back_to_python(tmp_path):
    client = await make_client(tmp_path, "http://127.0.0.1:1/score")
    async with contextlib.aclosing(client):
        d = (await client.post("/generate", json={"prompt": "hi", "routing_strategy": "kv_aware"})).json()
        assert d["scoring"]["scorer"] == "python"
        assert d["scoring"]["rust_attempted"] is True and d["scoring"]["rust_error"]
        assert "Python fallback used" in d["explanation"][0]
        ov = (await client.get("/api/overview")).json()
        assert ov["rust_fallbacks"] == 1 and ov["scorer_distribution"] == {"python": 1}
        assert (await client.get("/api/rust/health")).json()["status"] == "down"


async def test_rust_invalid_response_falls_back(tmp_path):
    """A scorer that returns the wrong node set must be rejected."""
    bogus = FastAPI()

    @bogus.post("/score")
    async def score(_body: dict):
        return {"ranked_nodes": [{"node_url": "http://evil", "free_kv_ratio": 1, "cache_pressure": 0, "load_ratio": 0,
                                  "uncertainty": 0, "stale_penalty": 0, "score": 99, "healthy": True, "stale": False}]}

    app, transport, _ = build_stack(tmp_path, rust_url="http://rust.test:9000/score", rust_enabled=True)
    transport.mount("rust.test:9000", bogus)
    async with httpx.AsyncClient(transport=transport, base_url="http://router.test:8000") as client:
        await app.state.registry.refresh_all()
        d = (await client.post("/generate", json={"prompt": "hi"})).json()
        assert d["scoring"]["scorer"] == "python" and "different node set" in d["scoring"]["rust_error"]
        assert d["selected_node"] != "http://evil"


async def test_rust_not_used_for_other_strategies(tmp_path, rust_scorer):
    client = await make_client(tmp_path, f"{rust_scorer}/score")
    async with contextlib.aclosing(client):
        for s in ("least_loaded", "round_robin"):
            d = (await client.post("/generate", json={"prompt": "hi", "routing_strategy": s})).json()
            assert d["scoring"]["scorer"] == "python" and d["scoring"]["rust_attempted"] is False
