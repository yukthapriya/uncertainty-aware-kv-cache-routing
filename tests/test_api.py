import asyncio

import httpx
import pytest
from starlette.testclient import TestClient

from tests.conftest import NODE_URLS, build_stack

N1, N2, N3 = NODE_URLS


async def gen(client, **kw):
    body = {"prompt": "Explain KV-cache routing", "session_id": "s1", **kw}
    return await client.post("/generate", json=body)


# ---------------- contract ----------------
async def test_generate_preserves_original_contract(stack):
    r = await gen(stack)
    assert r.status_code == 200, r.text
    d = r.json()
    for key in ("request_id", "selected_node", "tried_nodes", "uncertainty", "routing_scores", "router_metrics", "upstream_response"):
        assert key in d
    assert d["upstream_response"]["mock"] is True and d["backend"] == "mock"
    assert d["routing_strategy"] == "kv_aware"
    assert d["scoring"]["scorer"] == "python"  # Rust disabled in this stack
    assert d["router_metrics"]["requests_total"] == 1
    assert r.headers["x-request-id"] == d["request_id"]
    assert (await stack.get(f"/api/requests/{d['request_id']}")).status_code == 200


async def test_client_request_id_cannot_overwrite_a_trace(stack):
    first = (await gen(stack)).json()["request_id"]
    r = await stack.post("/generate", json={"prompt": "other"}, headers={"X-Request-ID": first})
    assert r.json()["request_id"] != first
    assert (await stack.get(f"/api/requests/{first}")).json()["prompt"] == "Explain KV-cache routing"


async def test_503_carries_header_request_id(stack):
    for i in (1, 2, 3):
        await stack.post(f"/api/simulation/nodes/node{i}/inject-failure", json={"failure_rate": 1.0})
    r = await gen(stack)
    assert r.status_code == 503
    assert r.json()["detail"]["request_id"] == r.headers["x-request-id"]


async def test_health_and_router_metrics_endpoints(stack):
    h = (await stack.get("/health")).json()
    assert h["node_count"] == 3 and h["healthy_node_count"] == 3
    m = (await stack.get("/metrics/router")).json()
    assert set(m) >= {"requests_total", "requests_failed", "fallbacks_total", "selected_per_node"}


@pytest.mark.parametrize(
    "body",
    [{"prompt": ""}, {"prompt": "x", "routing_strategy": "random"}, {"prompt": "x", "temperature": 3}, {"prompt": "x", "max_tokens": 0}],
)
async def test_generate_validation(stack, body):
    r = await stack.post("/generate", json=body)
    assert r.status_code == 422


# ---------------- strategies ----------------
async def test_least_loaded_picks_lowest_load(stack):
    d = (await gen(stack, routing_strategy="least_loaded")).json()
    assert d["selected_node"] == N1  # active 1 vs 4 vs 8
    assert [s["node_url"] for s in d["routing_scores"]] == [N1, N2, N3]


async def test_round_robin_rotates(stack):
    picks = [(await gen(stack, routing_strategy="round_robin")).json()["selected_node"] for _ in range(6)]
    assert set(picks) == {N1, N2, N3}
    assert picks[:3] == picks[3:]


async def test_kv_aware_responds_to_cache_pressure(stack):
    await stack.patch("/api/config", json={"weights": {"alpha": 1, "beta": 0.25, "gamma": 1, "delta": 2, "affinity": 0}})
    assert (await gen(stack)).json()["selected_node"] == N1
    # Fill node1's cache: it should drop below node2 in the ranking.
    r = await stack.patch("/api/simulation/nodes/node1", json={"kv_used_mb_base": 8000})
    assert r.status_code == 200
    d = (await gen(stack)).json()
    assert d["selected_node"] == N2
    assert d["routing_scores"][-1]["node_url"] in (N1, N3)


async def test_default_strategy_from_config(stack):
    await stack.patch("/api/config", json={"default_strategy": "least_loaded"})
    assert (await gen(stack)).json()["routing_strategy"] == "least_loaded"


# ---------------- failure handling ----------------
async def test_fallback_when_top_candidate_fails(stack):
    first = (await gen(stack, routing_strategy="least_loaded")).json()["selected_node"]
    name = {N1: "node1", N2: "node2", N3: "node3"}[first]
    await stack.post(f"/api/simulation/nodes/{name}/inject-failure", json={"failure_rate": 1.0})
    d = (await gen(stack, routing_strategy="least_loaded")).json()
    assert d["fallback"] is True
    assert d["tried_nodes"][0] == first and d["selected_node"] != first
    assert d["attempts"][0]["ok"] is False and d["attempts"][0]["status_code"] == 503
    assert any("after fallback" in e for e in d["explanation"])
    node = (await stack.get(f"/api/nodes/{name}")).json()
    assert node["status"] == "degraded" and node["stats"]["failures"] == 1
    ov = (await stack.get("/api/overview")).json()
    assert ov["router"]["fallbacks_total"] == 1 and ov["router"]["fallback_requests"] == 1
    # degraded node is skipped (not retried) on the next request
    d2 = (await gen(stack, routing_strategy="least_loaded")).json()
    assert first not in d2["tried_nodes"]


async def test_all_candidates_fail_returns_503_and_is_recorded(stack):
    for i in (1, 2, 3):
        await stack.post(f"/api/simulation/nodes/node{i}/inject-failure", json={"failure_rate": 1.0})
    r = await gen(stack)
    assert r.status_code == 503
    detail = r.json()["detail"]
    assert detail["message"] == "All candidate nodes failed during forwarding"
    trace = (await stack.get(f"/api/requests/{detail['request_id']}")).json()
    assert trace["status"] == "failed" and len(trace["attempts"]) == 3
    assert (await stack.get("/metrics/router")).json()["requests_failed"] == 1


async def test_disabled_nodes_detected_and_no_healthy_nodes_503(stack):
    for i in (1, 2, 3):
        r = await stack.post(f"/api/simulation/nodes/node{i}/disable")
        assert r.status_code == 200
    nodes = (await stack.get("/api/nodes")).json()["nodes"]
    assert {n["status"] for n in nodes} == {"unreachable"}
    r = await gen(stack)
    assert r.status_code == 503 and r.json()["detail"]["message"] == "No healthy nodes available for routing"
    assert (await stack.get("/metrics/router")).json()["requests_failed"] == 1
    await stack.post("/api/simulation/nodes/node2/restore")
    assert (await gen(stack)).json()["selected_node"] == N2


async def test_reset_restores_cluster(stack):
    await stack.post("/api/simulation/nodes/node1/disable")
    r = await stack.post("/api/simulation/reset", json={"clear_metrics": True})
    assert r.status_code == 200
    nodes = (await stack.get("/api/nodes")).json()["nodes"]
    assert all(n["status"] == "healthy" for n in nodes)


async def test_burst_runs_real_requests(stack):
    r = await stack.post("/api/simulation/burst", json={"count": 12, "concurrency": 4, "routing_strategy": "round_robin"})
    d = r.json()
    assert d["succeeded"] == 12 and sum(d["selection_distribution"].values()) == 12
    hist = (await stack.get("/api/requests", params={"source": "simulation"})).json()
    assert hist["total"] == 12


async def test_concurrent_requests_are_consistent(stack):
    rs = await asyncio.gather(*(gen(stack, routing_strategy=s) for s in ["kv_aware", "least_loaded", "round_robin"] * 15))
    assert all(r.status_code == 200 for r in rs)
    m = (await stack.get("/api/overview")).json()
    assert m["router"]["requests_total"] == 45
    assert sum(m["router"]["selected_per_node"].values()) == 45
    assert m["router"]["active_requests"] == 0
    assert m["strategy_distribution"] == {"kv_aware": 15, "least_loaded": 15, "round_robin": 15}


# ---------------- explorer / routing / config ----------------
async def test_request_history_filters_and_trace(stack):
    await gen(stack, routing_strategy="least_loaded")
    await gen(stack, routing_strategy="round_robin")
    all_ = (await stack.get("/api/requests")).json()
    assert all_["total"] == 2
    ll = (await stack.get("/api/requests", params={"strategy": "least_loaded"})).json()
    assert ll["total"] == 1
    trace = (await stack.get(f"/api/requests/{ll['items'][0]['request_id']}")).json()
    assert trace["timeline"][0]["stage"] == "received" and trace["node_snapshot"]
    assert (await stack.get("/api/requests/nope")).status_code == 404
    assert (await stack.get("/api/requests", params={"node": "node1"})).json()["total"] >= 1


async def test_preview_does_not_forward_or_count(stack):
    p = (await stack.post("/api/routing/preview", json={"prompt": "hi", "routing_strategy": "kv_aware"})).json()
    assert p["preview"] is True and p["would_select"] in NODE_URLS
    assert (await stack.get("/metrics/router")).json()["requests_total"] == 0
    rr1 = (await stack.post("/api/routing/preview", json={"prompt": "hi", "routing_strategy": "round_robin"})).json()
    rr2 = (await stack.post("/api/routing/preview", json={"prompt": "hi", "routing_strategy": "round_robin"})).json()
    assert rr1["would_select"] == rr2["would_select"]


async def test_routing_decisions_endpoint(stack):
    await gen(stack)
    d = (await stack.get("/api/routing/decisions")).json()["decisions"]
    assert d and d[0]["routing_scores"] and d[0]["explanation"]


async def test_config_patch_validation(stack):
    assert (await stack.patch("/api/config", json={"polling_interval_s": 0.1})).status_code == 422
    assert (await stack.patch("/api/config", json={"stale_after_s": 0.5})).status_code == 422
    assert (await stack.patch("/api/config", json={"polling_interval_s": 10, "stale_after_s": 5})).status_code == 422
    r = await stack.patch("/api/config", json={"max_active_requests": 32, "forward_timeout_s": 10})
    assert r.status_code == 200 and r.json()["router"]["max_active_requests"] == 32
    cfg = (await stack.get("/api/config")).json()
    assert cfg["auth"]["admin_token_configured"] is False and cfg["auth"]["enabled"] is False


async def test_node_detail_and_unknown_node(stack):
    await gen(stack)
    d = (await stack.get("/api/nodes/node1")).json()
    assert d["config"]["backend"] == "mock" and "kv_history" in d and d["simulation"]["reachable"]
    assert (await stack.get("/api/nodes/node9")).status_code == 404


# ---------------- benchmarks ----------------
async def test_benchmark_executes_and_is_persisted(stack):
    r = await stack.post("/api/benchmarks", json={"requests": 9, "concurrency": 3, "strategies": ["kv_aware", "round_robin"]})
    assert r.status_code == 202, r.text
    assert (await stack.post("/api/benchmarks", json={"requests": 5})).status_code == 409
    await stack.app.state.benchmarks.wait()
    run = (await stack.get(f"/api/benchmarks/{r.json()['run_id']}")).json()
    assert run["status"] == "completed"
    res = run["results"]["round_robin"]
    assert res["successful_requests"] == 9 and res["p95_latency_ms"] is not None
    assert sum(res["selection_distribution"].values()) == 9
    assert (await stack.get("/api/requests", params={"source": "benchmark"})).json()["total"] == 18
    types = [e["type"] for e in (await stack.get("/api/events")).json()["events"]]
    assert "benchmark.progress" in types and "benchmark.completed" in types


async def test_benchmark_with_failure_condition_restores_node(stack):
    r = await stack.post("/api/benchmarks", json={
        "requests": 12, "concurrency": 2, "strategies": ["round_robin"],
        "failure": {"node_url": N2, "mode": "failure_rate", "failure_rate": 1.0}})
    await stack.app.state.benchmarks.wait()
    run = (await stack.get(f"/api/benchmarks/{r.json()['run_id']}")).json()
    assert run["results"]["round_robin"]["fallback_requests"] >= 1
    sim = (await stack.get("/api/simulation")).json()
    assert next(n for n in sim["nodes"] if n["url"] == N2)["behaviour"]["failure_rate"] == 0.0


async def test_benchmark_validation(stack):
    assert (await stack.post("/api/benchmarks", json={"requests": 100000})).status_code == 422
    assert (await stack.post("/api/benchmarks", json={"workload": "nope"})).status_code == 422


# ---------------- safety ----------------
async def test_simulation_disabled_for_vllm_backend(tmp_path):
    app, transport, _ = build_stack(tmp_path, backend="vllm")
    async with httpx.AsyncClient(transport=transport, base_url="http://router.test:8000") as c:
        assert (await c.post("/api/simulation/nodes/node1/disable")).status_code == 403
        assert (await c.get("/api/simulation")).json()["enabled"] is False
        assert (await c.get("/api/config")).json()["backend_mode"] == "vllm"


async def test_admin_token_required_when_configured(tmp_path):
    app, transport, _ = build_stack(tmp_path, admin_token="s3cret-admin-token-123456")
    async with httpx.AsyncClient(transport=transport, base_url="http://router.test:8000") as c:
        assert (await c.post("/api/simulation/nodes/node1/disable")).status_code == 401
        assert (await c.patch("/api/config", json={"rust_enabled": False})).status_code == 401
        # legacy X-Admin-Token header is still accepted
        ok = await c.post("/api/simulation/nodes/node1/disable", headers={"X-Admin-Token": "s3cret-admin-token-123456"})
        assert ok.status_code == 200
        cfg = (await c.get("/api/config", headers={"Authorization": "Bearer s3cret-admin-token-123456"})).json()
        assert cfg["admin_token_required"] is True and "s3cret-admin-token-123456" not in str(cfg)
    import os
    os.environ.pop("KVROUTE_ADMIN_TOKEN", None)


# ---------------- websocket ----------------
def test_websocket_hello_and_live_events(tmp_path):
    app, transport, _ = build_stack(tmp_path)
    with TestClient(app) as tc:  # runs lifespan: real polling against in-process nodes is not possible here,
        with tc.websocket_connect("/ws/events") as ws:  # so we only assert the event protocol.
            hello = ws.receive_json()
            assert hello["type"] == "hello" and "cluster" in hello["data"]
            app.state.events.publish("test.event", {"x": 1})
            msg = ws.receive_json()
            while msg["type"] not in ("test.event",):
                msg = ws.receive_json()
            assert msg["data"] == {"x": 1} and msg["seq"] > hello["seq"] - 1


# ---------------- review regressions ----------------
async def test_cross_site_mutations_are_rejected(stack):
    r = await stack.post("/api/simulation/nodes/node1/disable", headers={"Origin": "http://evil.example", "Content-Type": "text/plain"})
    assert r.status_code == 403
    assert (await stack.get("/api/simulation")).json()["nodes"][0]["behaviour"]["down"] is False
    # same host on another port (Vite dev server / nginx frontend) is allowed
    r = await stack.post("/generate", json={"prompt": "hi"}, headers={"Origin": "http://router.test:5173"})
    assert r.status_code == 200
    # no Origin (curl, server-to-server) is allowed
    assert (await stack.post("/generate", json={"prompt": "hi"})).status_code == 200


def test_cross_site_websocket_rejected(tmp_path):
    app, _, _ = build_stack(tmp_path)
    from starlette.websockets import WebSocketDisconnect
    with TestClient(app) as tc:
        with pytest.raises(WebSocketDisconnect):
            with tc.websocket_connect("/ws/events", headers={"Origin": "http://evil.example"}) as ws:
                ws.receive_json()
        with tc.websocket_connect("/ws/events", headers={"Origin": "http://testserver"}) as ws:
            assert ws.receive_json()["type"] == "hello"


async def test_metrics_reset_keeps_in_flight_count(stack):
    from kv_router.metrics import RouterMetrics
    m = RouterMetrics()
    m.active_requests = 2
    m.requests_total = 5
    m.reset()
    assert m.active_requests == 2 and m.requests_total == 0


async def test_single_node_failure_is_not_a_fallback(tmp_path):
    from tests.conftest import NODE_URLS as URLS
    app, transport, _ = build_stack(tmp_path, extra={"nodes": [{"url": URLS[0], "name": "node1", "backend": "mock"}]})
    async with httpx.AsyncClient(transport=transport, base_url="http://router.test:8000") as c:
        await c.post("/api/simulation/nodes/node1/inject-failure", json={"failure_rate": 1.0})
        r = await gen(c)
        assert r.status_code == 503
        trace = (await c.get(f"/api/requests/{r.json()['detail']['request_id']}")).json()
        assert trace["fallback"] is False
        assert (await c.get("/api/overview")).json()["router"]["fallback_requests"] == 0


async def test_failed_request_that_fell_back_counts_as_fallback_request(stack):
    for i in (1, 2, 3):
        await stack.post(f"/api/simulation/nodes/node{i}/inject-failure", json={"failure_rate": 1.0})
    r = await gen(stack)
    assert r.status_code == 503
    assert (await stack.get("/api/overview")).json()["router"]["fallback_requests"] == 1


async def test_benchmark_shutdown_restores_node_and_finalises_run(tmp_path):
    app, transport, mocks = build_stack(tmp_path)
    mgr = app.state.benchmarks
    from kv_router.bench_manager import BenchmarkConfig, FailureCondition
    run = mgr.start(BenchmarkConfig(strategies=["kv_aware"], requests=200, concurrency=1,
                                    failure=FailureCondition(node_url=NODE_URLS[1], mode="down")))
    for _ in range(100):
        await asyncio.sleep(0.02)
        if (await app.state.simulation.node_state(NODE_URLS[1]))["behaviour"]["down"]:
            break
    await mgr.shutdown(timeout_s=10)
    assert (await app.state.simulation.node_state(NODE_URLS[1]))["behaviour"]["down"] is False
    assert app.state.store.get_benchmark(run["run_id"])["status"] == "cancelled"


def test_store_marks_interrupted_runs_failed(tmp_path):
    from kv_router.store import Store
    s = Store(str(tmp_path / "x.db"))
    s.save_benchmark({"run_id": "r1", "created_ts": 1.0, "status": "running", "backend": "mock", "config": {}, "results": None})
    s.close()
    row = Store(str(tmp_path / "x.db")).get_benchmark("r1")
    assert row["status"] == "failed" and "interrupted" in row["error"]
