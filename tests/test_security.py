"""Authentication, authorization and hardening tests.

These enumerate the app's routes, so a new endpoint is automatically checked:
it must either be explicitly public or reject unauthenticated callers.
"""
from __future__ import annotations

import asyncio
import logging
import os
import time

import httpx
import pytest
from fastapi.routing import APIRoute
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from kv_router.security import ClientIdentifier, host_allowed, load_security_settings
from tests.conftest import NODE_URLS, build_stack

API = "viewer-token-0123456789abcdef"
ADMIN = "admin-token-0123456789abcdef"
BASE = "http://router.test:8000"
PUBLIC_PATHS = {"/health", "/api/auth/session"}
SECURITY = {"allowed_hosts": ["router.test", "testserver", "localhost", "127.0.0.1"]}


def bearer(tok: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {tok}"}


def concrete(path: str) -> str:
    return path.replace("{node_id}", "node1").replace("{request_id}", "missing").replace("{run_id}", "missing")


def is_admin_route(route: APIRoute) -> bool:
    return any(getattr(d.dependency, "__name__", "") == "require_admin" for d in route.dependencies)


def api_routes(app):
    for r in app.routes:
        if isinstance(r, APIRoute) and not r.path.startswith(("/docs", "/openapi", "/redoc")) and "{full_path" not in r.path:
            for m in sorted(r.methods - {"HEAD", "OPTIONS"}):
                yield m, r


@pytest.fixture
async def secured(tmp_path):
    app, transport, mocks = build_stack(tmp_path, api_token=API, admin_token=ADMIN, extra={"security": SECURITY})
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        for i in (1, 2, 3):
            await c.patch(f"/api/simulation/nodes/node{i}", json={"jitter": False}, headers=bearer(ADMIN))
        await app.state.registry.refresh_all()
        c.app = app  # type: ignore[attr-defined]
        yield c
    for var in ("KVROUTE_API_TOKEN", "KVROUTE_ADMIN_TOKEN"):
        os.environ.pop(var, None)


# --------------------------------------------------------------------------
# Every non-public endpoint requires authentication
# --------------------------------------------------------------------------
async def test_every_protected_route_rejects_anonymous_and_wrong_token(secured):
    secured.app.state.auth_limiter.limit = 10_000  # this test deliberately sends many bad tokens
    checked = 0
    for method, route in api_routes(secured.app):
        if route.path in PUBLIC_PATHS:
            continue
        for headers in ({}, bearer("wrong-token-wrong-token-xx"), {"X-Admin-Token": "nope-nope-nope-nope"}):
            r = await secured.request(method, concrete(route.path), headers=headers, json={} if method != "GET" else None)
            assert r.status_code == 401, (method, route.path, headers, r.status_code)
            assert r.headers.get("www-authenticate") == "Bearer"
        checked += 1
    assert checked >= 30  # sanity: the enumeration really covered the API


async def test_viewer_can_read_but_every_admin_route_is_forbidden(secured):
    admin_routes = [(m, r) for m, r in api_routes(secured.app) if is_admin_route(r)]
    assert len(admin_routes) >= 10
    for method, route in admin_routes:
        r = await secured.request(method, concrete(route.path), headers=bearer(API), json={} if method != "GET" else None)
        assert r.status_code == 403, (method, route.path, r.status_code)
    # nothing changed on the nodes
    states = (await secured.get("/api/simulation", headers=bearer(API))).json()["nodes"]
    assert all(not s["behaviour"]["down"] for s in states)
    for path in ("/api/overview", "/api/requests", "/api/nodes", "/api/config", "/metrics/router", "/api/benchmarks"):
        assert (await secured.get(path, headers=bearer(API))).status_code == 200, path
    assert (await secured.post("/generate", json={"prompt": "hi"}, headers=bearer(API))).status_code == 200


async def test_admin_can_perform_admin_actions(secured):
    r = await secured.post("/api/simulation/nodes/node1/disable", headers=bearer(ADMIN))
    assert r.status_code == 200
    r = await secured.patch("/api/config", json={"default_strategy": "round_robin"}, headers=bearer(ADMIN))
    assert r.status_code == 200 and r.json()["router"]["default_strategy"] == "round_robin"


async def test_prompts_and_responses_not_exposed_without_auth(secured):
    secret_prompt = "confidential-prompt-text-42"
    d = (await secured.post("/generate", json={"prompt": secret_prompt}, headers=bearer(API))).json()
    for path in (f"/api/requests/{d['request_id']}", f"/api/requests?q={secret_prompt}", "/api/overview", "/api/events",
                 "/api/routing/decisions", f"/api/nodes/{d['selected_node']}"):
        r = await secured.get(path)
        assert r.status_code == 401 and secret_prompt not in r.text, path
    # unauthenticated /health is liveness only: no node URLs, metrics or config
    h = (await secured.get("/health")).json()
    assert h == {"status": "ok", "auth": "required"}
    full = (await secured.get("/health", headers=bearer(API))).json()
    assert full["node_count"] == 3 and "last_known_metrics" in full


async def test_session_endpoint_reports_role(secured):
    assert (await secured.get("/api/auth/session")).json() == {"auth_enabled": True, "authenticated": False, "role": None}
    assert (await secured.get("/api/auth/session", headers=bearer(API))).json()["role"] == "viewer"
    assert (await secured.get("/api/auth/session", headers=bearer(ADMIN))).json()["role"] == "admin"


async def test_secrets_never_returned(secured):
    for tok in (API, ADMIN):
        for path in ("/api/config", "/health", "/api/overview", "/api/auth/session"):
            assert tok not in (await secured.get(path, headers=bearer(tok))).text


async def test_benchmark_runner_authenticates_internally(secured):
    r = await secured.post("/api/benchmarks", json={"strategies": ["kv_aware"], "requests": 6, "concurrency": 2},
                           headers=bearer(ADMIN))
    assert r.status_code == 202
    await secured.app.state.benchmarks.wait()
    run = (await secured.get(f"/api/benchmarks/{r.json()['run_id']}", headers=bearer(API))).json()
    assert run["status"] == "completed"
    assert run["results"]["kv_aware"]["successful_requests"] == 6


# --------------------------------------------------------------------------
# Brute force, host validation, CSRF, body size, load shedding
# --------------------------------------------------------------------------
async def test_failed_auth_is_rate_limited(tmp_path):
    sec = {**SECURITY, "auth_failure_limit": 5, "auth_failure_window_s": 60}
    app, transport, _ = build_stack(tmp_path, api_token=API, extra={"security": sec})
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        for _ in range(5):
            assert (await c.get("/api/overview", headers=bearer("guess-guess-guess-guess"))).status_code == 401
        r = await c.get("/api/overview", headers=bearer("guess-guess-guess-guess"))
        assert r.status_code == 429 and "retry-after" in r.headers
        # while blocked, even a correct guess is not evaluated
        assert (await c.get("/api/overview", headers=bearer(API))).status_code == 429


async def test_dns_rebinding_host_rejected(secured):
    r = await secured.get("/api/overview", headers={**bearer(API), "Host": "attacker.example"})
    assert r.status_code == 400
    r = await secured.get("/health", headers={"Host": "attacker.example:8000"})
    assert r.status_code == 400


def test_host_allowed_matching():
    allowed = ["localhost", "127.0.0.1", "::1", "*.corp.example"]
    assert host_allowed("localhost:8000", allowed) and host_allowed("[::1]:8000", allowed)
    assert host_allowed("kv.corp.example", allowed) and not host_allowed("corp.example", allowed)
    assert not host_allowed("localhost.attacker.example", allowed) and not host_allowed("", allowed)
    assert not host_allowed("evilcorp.example", allowed)
    assert host_allowed("anything", ["*"])


async def test_cross_site_post_rejected_even_with_token(secured):
    r = await secured.post("/generate", json={"prompt": "x"}, headers={**bearer(API), "Origin": "http://evil.example"})
    assert r.status_code == 403


async def test_body_size_limit(secured):
    r = await secured.post("/generate", content=b"x" * 1_100_000, headers={**bearer(API), "content-type": "application/json"})
    assert r.status_code == 413


async def test_inflight_limit_returns_429(tmp_path):
    app, transport, _ = build_stack(tmp_path, extra={"security": {**SECURITY, "max_inflight_generate": 0}})
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        r = await c.post("/generate", json={"prompt": "x"})
        assert r.status_code == 429


async def test_security_headers_present(secured):
    r = await secured.get("/health")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert "frame-ancestors 'none'" in r.headers["content-security-policy"]
    r = await secured.get("/api/overview", headers=bearer(API))
    assert r.headers["cache-control"] == "no-store"


async def test_no_cors_headers_for_unlisted_origin(secured):
    r = await secured.get("/api/overview", headers={**bearer(API), "Origin": "http://evil.example"})
    assert "access-control-allow-origin" not in r.headers


# --------------------------------------------------------------------------
# WebSocket: authenticated before accept
# --------------------------------------------------------------------------
def _ws_stack(tmp_path, **sec):
    app, _, _ = build_stack(tmp_path, api_token=API, admin_token=ADMIN, extra={"security": {**SECURITY, **sec}})
    return app


def _expect_rejected(tc, url, **kw):
    with pytest.raises(WebSocketDisconnect) as exc:
        with tc.websocket_connect(url, **kw) as ws:
            ws.receive_json()
    assert exc.value.code == 1008


def test_websocket_requires_ticket(tmp_path):
    app = _ws_stack(tmp_path)
    with TestClient(app) as tc:
        _expect_rejected(tc, "/ws/events")
        _expect_rejected(tc, "/ws/events?ticket=forged-ticket")
        # bearer header alone is not accepted on the socket (tickets only)
        _expect_rejected(tc, "/ws/events", headers=bearer(API))
        # anonymous callers cannot get a ticket
        assert tc.post("/api/auth/ws-ticket").status_code == 401
        ticket = tc.post("/api/auth/ws-ticket", headers=bearer(API)).json()["ticket"]
        with tc.websocket_connect(f"/ws/events?ticket={ticket}") as ws:
            assert ws.receive_json()["type"] == "hello"
        # single use
        _expect_rejected(tc, f"/ws/events?ticket={ticket}")


def test_websocket_ticket_expires(tmp_path):
    app = _ws_stack(tmp_path, ws_ticket_ttl_s=0.05)
    with TestClient(app) as tc:
        ticket = tc.post("/api/auth/ws-ticket", headers=bearer(API)).json()["ticket"]
        time.sleep(0.1)
        _expect_rejected(tc, f"/ws/events?ticket={ticket}")


def test_websocket_rejects_foreign_host_and_origin(tmp_path):
    app = _ws_stack(tmp_path)
    with TestClient(app) as tc:
        t1 = tc.post("/api/auth/ws-ticket", headers=bearer(API)).json()["ticket"]
        _expect_rejected(tc, f"/ws/events?ticket={t1}", headers={"Host": "attacker.example"})
        t2 = tc.post("/api/auth/ws-ticket", headers=bearer(API)).json()["ticket"]
        _expect_rejected(tc, f"/ws/events?ticket={t2}", headers={"Origin": "http://evil.example"})


def test_tokens_tickets_and_prompts_not_logged(tmp_path, caplog):
    app = _ws_stack(tmp_path)
    caplog.set_level(logging.DEBUG)
    with TestClient(app) as tc:
        tc.post("/generate", json={"prompt": "secret-prompt-body-xyz"}, headers=bearer(API))
        tc.get("/api/overview", headers=bearer("wrong-token-should-not-be-logged"))
        ticket = tc.post("/api/auth/ws-ticket", headers=bearer(ADMIN)).json()["ticket"]
        with tc.websocket_connect(f"/ws/events?ticket={ticket}") as ws:
            ws.receive_json()
    logged = "\n".join(str(r.__dict__) for r in caplog.records)
    for secret in (API, ADMIN, ticket, "wrong-token-should-not-be-logged", "secret-prompt-body-xyz"):
        assert secret not in logged, secret
    assert "auth_failed" in logged


# --------------------------------------------------------------------------
# Configuration validation and secret loading
# --------------------------------------------------------------------------
def test_weak_or_missing_tokens_rejected(monkeypatch, tmp_path):
    monkeypatch.setenv("KVROUTE_API_TOKEN", "short")
    with pytest.raises(ValueError, match="at least 16"):
        load_security_settings({})
    monkeypatch.setenv("KVROUTE_API_TOKEN", ADMIN)
    monkeypatch.setenv("KVROUTE_ADMIN_TOKEN", ADMIN)
    with pytest.raises(ValueError, match="must differ"):
        load_security_settings({})
    monkeypatch.delenv("KVROUTE_API_TOKEN")
    monkeypatch.delenv("KVROUTE_ADMIN_TOKEN")
    monkeypatch.setenv("KVROUTE_REQUIRE_AUTH", "true")
    with pytest.raises(ValueError, match="REQUIRE_AUTH"):
        load_security_settings({})


def test_token_file_secret(monkeypatch, tmp_path):
    f = tmp_path / "admin_token"
    f.write_text(ADMIN + "\n")
    monkeypatch.delenv("KVROUTE_ADMIN_TOKEN", raising=False)
    monkeypatch.setenv("KVROUTE_ADMIN_TOKEN_FILE", str(f))
    assert load_security_settings({}).admin_token == ADMIN


def test_forwarded_for_only_trusted_from_proxies():
    ids = ClientIdentifier(["10.0.0.0/8"])
    assert ids.client_ip("10.1.2.3", {"x-forwarded-for": "1.1.1.1, 203.0.113.9"}) == "203.0.113.9"
    assert ids.client_ip("198.51.100.7", {"x-forwarded-for": "203.0.113.9"}) == "198.51.100.7"


async def test_api_schema_and_docs_not_public_when_auth_enabled(secured):
    for path in ("/openapi.json", "/docs", "/redoc"):
        r = await secured.get(path)
        assert r.status_code in (401, 404), path
        assert "/api/simulation/reset" not in r.text


async def test_open_mode_without_tokens_is_explicit(tmp_path):
    app, transport, _ = build_stack(tmp_path)
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        s = (await c.get("/api/auth/session")).json()
        assert s == {"auth_enabled": False, "authenticated": True, "role": "admin"}
        assert (await c.get("/api/config")).json()["auth"]["enabled"] is False
        assert (await c.get("/openapi.json")).status_code == 200  # docs stay available for local development


# --------------------------------------------------------------------------
# Rust scorer: hung scorer, circuit breaker, configurable failure policy
# --------------------------------------------------------------------------
class FakeScorer:
    """ASGI scorer whose behaviour can be switched: hang | error | proxy."""

    def __init__(self, real_base: str | None = None) -> None:
        self.mode = "hang"
        self.real_base = real_base
        self.calls = 0

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return
        body = b""
        while True:
            msg = await receive()
            body += msg.get("body", b"")
            if not msg.get("more_body"):
                break
        self.calls += 1
        if self.mode == "hang":
            await asyncio.sleep(3600)
        if self.mode == "proxy" and self.real_base:
            async with httpx.AsyncClient() as c:
                r = await c.request(scope["method"], self.real_base + scope["path"], content=body,
                                    headers={"content-type": "application/json"})
            status, payload = r.status_code, r.content
        else:
            status, payload = 500, b'{"error":"boom"}'
        await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": payload})


def _rust_stack(tmp_path, scorer, **rust):
    app, transport, _ = build_stack(
        tmp_path, rust_url="http://rust.test:9000/score", rust_enabled=True,
        extra={"security": SECURITY, "rust_scorer": {"enabled": True, "url": "http://rust.test:9000/score",
                                                     "timeout_s": 0.3, "failure_threshold": 2, "cooldown_s": 30,
                                                     "on_failure": "python", **rust}},
    )
    transport.mount("rust.test:9000", scorer)
    return app, transport


async def test_hung_rust_scorer_is_bounded_then_skipped(tmp_path):
    scorer = FakeScorer()
    app, transport = _rust_stack(tmp_path, scorer)
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        await app.state.registry.refresh_all()
        for _ in range(2):  # each call is cut off at timeout_s
            t = time.perf_counter()
            d = (await c.post("/generate", json={"prompt": "hi"})).json()
            assert time.perf_counter() - t < 1.5
            assert d["scoring"]["scorer"] == "python" and "timed out" in d["scoring"]["rust_error"]
            assert d["scoring"]["rust_attempted"] is True
        # circuit is now open: Rust is skipped without waiting
        t = time.perf_counter()
        d = (await c.post("/generate", json={"prompt": "hi"})).json()
        assert time.perf_counter() - t < 0.25
        assert d["scoring"]["rust_attempted"] is False and d["scoring"]["rust_error"].startswith("skipped")
        assert scorer.calls == 2
        st = app.state.engine.rust.as_dict(True, "x")
        assert st["circuit"] == "open" and st["timeouts"] == 2 and st["skipped_calls"] == 1
        ov = (await c.get("/api/overview")).json()
        assert ov["rust_fallbacks"] == 3
        assert any(e["type"] == "rust.circuit_opened" for e in (await c.get("/api/events")).json()["events"])
        # the health check is bounded too
        t = time.perf_counter()
        h = (await c.get("/api/rust/health")).json()
        assert time.perf_counter() - t < 1.5 and h["status"] == "down"


async def test_circuit_half_open_then_closes_on_success(tmp_path, rust_scorer):
    scorer = FakeScorer(real_base=rust_scorer)
    scorer.mode = "error"
    app, transport = _rust_stack(tmp_path, scorer, cooldown_s=0.2)
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        await app.state.registry.refresh_all()
        for _ in range(2):
            assert (await c.post("/generate", json={"prompt": "hi"})).json()["scoring"]["scorer"] == "python"
        assert app.state.engine.rust.circuit() == "open"
        await asyncio.sleep(0.25)
        assert app.state.engine.rust.circuit() == "half_open"
        # one failing probe in half-open re-opens immediately
        await c.post("/generate", json={"prompt": "hi"})
        assert app.state.engine.rust.circuit() == "open"
        await asyncio.sleep(0.25)
        scorer.mode = "proxy"  # scorer recovered
        d = (await c.post("/generate", json={"prompt": "hi"})).json()
        assert d["scoring"]["scorer"] == "rust"
        assert app.state.engine.rust.circuit() == "closed"


async def test_on_failure_reject_returns_503(tmp_path):
    scorer = FakeScorer()
    scorer.mode = "error"
    app, transport = _rust_stack(tmp_path, scorer, on_failure="reject")
    async with httpx.AsyncClient(transport=transport, base_url=BASE) as c:
        await app.state.registry.refresh_all()
        r = await c.post("/generate", json={"prompt": "hi"})
        assert r.status_code == 503 and "on_failure=reject" in r.json()["detail"]["message"]
        assert (await c.get("/metrics/router")).json()["requests_failed"] == 1
        # non-KV strategies never use Rust, so they are unaffected
        assert (await c.post("/generate", json={"prompt": "hi", "routing_strategy": "least_loaded"})).status_code == 200
        assert (await c.post("/api/routing/preview", json={"prompt": "hi"})).status_code == 503


def test_uvicorn_style_websocket_log_line_is_redacted(caplog):
    from kv_router.security import install_log_redaction
    install_log_redaction()
    caplog.set_level(logging.INFO)
    logging.getLogger("uvicorn.error").info('%s - "WebSocket %s" [accepted]', "10.0.0.1:5555",
                                           "/ws/events?after=3&ticket=abcDEF123_secret-value")
    assert "abcDEF123_secret-value" not in caplog.text and "ticket=<redacted>" in caplog.text


def test_trusted_proxy_hostname_resolved_immediately(monkeypatch):
    import socket as _socket
    monkeypatch.setattr(_socket, "getaddrinfo", lambda h, p: [(None, None, None, None, ("172.18.0.7", 0))])
    monkeypatch.setattr(time, "monotonic", lambda: 5.0)  # freshly started container
    ids = ClientIdentifier(["frontend"])
    assert ids.client_ip("172.18.0.7", {"x-forwarded-for": "192.0.2.10"}) == "192.0.2.10"


def test_trusted_proxy_unresolvable_at_start_is_retried(monkeypatch):
    import socket as _socket
    now = [100.0]
    monkeypatch.setattr(time, "monotonic", lambda: now[0])
    answers = {"ok": False}

    def fake(h, p):
        if not answers["ok"]:
            raise OSError("no such host yet")
        return [(None, None, None, None, ("172.18.0.7", 0))]

    monkeypatch.setattr(_socket, "getaddrinfo", fake)
    ids = ClientIdentifier(["frontend"])
    assert ids.client_ip("172.18.0.7", {"x-forwarded-for": "192.0.2.10"}) == "172.18.0.7"  # proxy not up yet
    answers["ok"] = True
    now[0] += 1.5
    assert ids.client_ip("172.18.0.7", {"x-forwarded-for": "192.0.2.10"}) == "192.0.2.10"


async def test_host_header_cannot_change_the_path_used_for_auth(tmp_path):
    """A crafted Host must not make the auth check see a public path (/health)
    while the router dispatches a protected one (PYSEC-2026-161/248 class)."""
    app, _, _ = build_stack(tmp_path, api_token=API, extra={"security": {**SECURITY, "allowed_hosts": ["*"]}})
    sent: list[dict] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        sent.append(message)

    for host in (b"router.test/health?", b"router.test/health#", b"@router.test/health"):
        sent.clear()
        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET", "scheme": "http",
            "path": "/api/overview", "raw_path": b"/api/overview", "query_string": b"", "root_path": "",
            "headers": [(b"host", host)], "client": ("127.0.0.1", 5555), "server": ("router.test", 8000),
        }
        await app(scope, receive, send)
        start = next(m for m in sent if m["type"] == "http.response.start")
        assert start["status"] == 401, (host, start["status"])
