# KVRoute

**Uncertainty-Aware Inference Infrastructure**

KVRoute is a router for LLM inference clusters. It picks an inference node for each request from live KV-cache usage, node load, session affinity and an estimate of how uncertain the request is. If the chosen node fails, it falls back to the next one. Scoring can run in a Rust service, and the router falls back to Python automatically when Rust is unavailable. A web console shows every routing decision as it happens.

![System overview](docs/screenshots/01-overview.png)

> **Mock vs. real inference.** By default the stack runs **mock inference nodes**. They report synthetic KV/load metrics and return a templated text after a simulated 50–200 ms delay. No language model runs. The routing, health polling, fallback, latency and benchmark numbers are real measurements of this system on your machine. The UI labels mock output and mock benchmarks as such. To route to real models, see [vLLM backend](#vllm-backend).

---

## Contents

- [Quick start](#quick-start)
- [Architecture](#architecture)
- [The console](#the-console)
- [Routing strategies and scoring](#routing-strategies-and-scoring)
- [Python / Rust scoring](#python--rust-scoring)
- [API](#api)
- [Configuration](#configuration)
- [vLLM backend](#vllm-backend)
- [Authentication and security](#authentication-and-security)
- [Failure simulation](#failure-simulation)
- [Benchmarks](#benchmarks)
- [Testing](#testing)
- [Repository layout](#repository-layout)
- [Limitations](#limitations)

---

## Quick start

### Docker (everything)

```bash
docker compose up --build
```

| Service | URL |
|---|---|
| Console (nginx → router) | http://localhost:8080 |
| Router API | http://localhost:8000 |

The stack has six services: `frontend`, `router`, `rust-scorer`, and `mock-node-1/2/3`. Each one has a healthcheck, and the router starts only after the nodes and the scorer are healthy.

- The published ports bind to **127.0.0.1 only** (`KVROUTE_BIND`). You can change them with `KVROUTE_UI_PORT` and `KVROUTE_API_PORT`.
- The mock nodes (with their failure-injection admin API) and the Rust scorer are reachable only on the internal compose network.
- Containers run as non-root users.
- With no tokens configured, the stack runs in open local-development mode; the console says so on the Settings page. To require sign-in:

```bash
cp .env.example .env            # untracked; docker compose reads it automatically
python3 -c "import secrets; print(secrets.token_urlsafe(32))"   # once for each token
# put the values in KVROUTE_API_TOKEN / KVROUTE_ADMIN_TOKEN in .env, then:
docker compose up --build
```

### Local (no Docker)

Requirements: Python 3.11+, Rust (stable), Node 20+.

```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt
(cd rust_scorer && cargo build --release)
(cd frontend && npm ci && npm run build)

scripts/run_local.sh        # 3 mock nodes :8101-8103, Rust scorer :9000, router :8000
open http://localhost:8000  # the router serves the built console
scripts/stop_local.sh
```

This runs in open mode. To run locally with authentication, export the tokens first, for example `set -a; . ./.env; set +a; scripts/run_local.sh`.

When `frontend/dist` exists, the router serves it and returns `index.html` for client-side routes. For frontend development with hot reload, run `cd frontend && npm run dev` and open http://localhost:5173. Vite proxies `/api`, `/generate`, `/health`, `/metrics` and `/ws` to `KVROUTE_API`, which defaults to `http://localhost:8000`.

---

## Architecture

```
            browser ── HTTP + WebSocket (/ws/events)
               │
   ┌───────────▼─────────────────────────────────────────────┐
   │ router (FastAPI, kv_router/)                            │
   │  NodeRegistry ── polls /metrics every 2 s ─────────────┐ │
   │  RoutingEngine ── estimate uncertainty → score → forward│ │
   │     │   └─ fallback to next candidate on failure       │ │
   │     ├─ POST /score ──► rust-scorer (actix-web)         │ │
   │     │   (Python scoring if disabled/unreachable)       │ │
   │  EventBus (seq-numbered) ─► WebSocket clients          │ │
   │  SQLite: request traces, benchmark runs                │ │
   │  BenchmarkManager / SimulationController               │ │
   └──────────────┬────────────────────────────────────────┬┘
                  │ /generate (mock) or /v1/completions (vLLM)
        ┌─────────▼────────┐ ┌──────────────┐ ┌────────────▼─┐
        │ node1            │ │ node2        │ │ node3        │
        └──────────────────┘ └──────────────┘ └──────────────┘
```

**Request path.** The path for `POST /generate` is:

1. Read node states.
2. Estimate uncertainty from the prompt length, temperature and token rarity heuristics.
3. Rank the healthy candidates with the requested strategy. KV-aware ranking runs in Rust when it is enabled.
4. Forward the request to rank 1.
5. If that fails (connection error, timeout or HTTP error), mark the node *degraded* for 15 s and try the next candidate.
6. Return the upstream response along with the scores, scorer, attempts, timeline and explanation.

Every request is stored with its node snapshot and published as events.

**Node health.** Each node is in one of these states:

| State | Meaning |
|---|---|
| `healthy` | Polled successfully within the last 6 s. |
| `degraded` | A forward to it failed in the last 15 s. It is excluded from routing until the window ends. |
| `stale` | It has not been polled successfully for more than 6 s. |
| `unreachable` | The poll failed. |
| `unknown` | It has not been polled yet. |

The original polling defaults were interval 5 s and stale 10 s. They are now 2 s and 6 s so the console reacts faster. Both are configurable.

### What was preserved

- The original FastAPI router module, the `kv_aware` / `least_loaded` / `round_robin` strategies and the KV-aware formula.
- The heuristic uncertainty estimator, the fallback loop and the Python ↔ Rust `/score` interop.
- `POST /generate`, `GET /health` and `GET /metrics/router`. Their original fields are unchanged, and new fields are only added.
- The `benchmark.py` CLI, which now uses the same benchmark core as the UI.

---

## The console

The console has eight pages. All of them read from the router API and update over the WebSocket. No metric in the UI is hardcoded.

| Page | What it does |
|---|---|
| **System Overview** | Request totals, success/failure, fallbacks, latency p50/p95, uncertainty, node health, KV utilisation, strategy distribution, request activity, latency trend and a live event feed. |
| **Inference Playground** | Sends a real `/generate` request with a chosen strategy, max tokens, temperature and session. Shows the selected node, scorer (Rust or Python), candidate ranking with per-term contributions, the execution timeline, forward attempts, a server-generated explanation and the upstream response. Mock output is labelled as mock. |
| **Live Node Topology** | Router, scorer and node graph. Packets animate only for real `routing.decision` events. Click a node to see its KV and load history, failures and recent requests. |
| **Routing Intelligence** | A dry-run `POST /api/routing/preview` that is re-scored on every node snapshot, so you can watch the KV-aware ranking change as cache usage changes. It also shows a per-term score table and recent decisions. |
| **Failure Simulation Lab** | Per-node controls: hard down, failure probability, KV usage, load and jitter. Includes a 10-step guided scenario (normal → inject failure → 503 → degraded → fallback → metrics), traffic bursts and status-transition events. |
| **Benchmark Laboratory** | Runs benchmarks in the router with live progress. Results show p50/p95/p99, throughput, distribution, failures/fallbacks and scorer, plus a history of past runs. |
| **Request Explorer** | Every stored request, with search and filters by strategy, node, status and source. Opening one shows its full trace. |
| **System Configuration** | Default strategy, scoring weights, polling, toggling Rust scoring, a Rust health check, node endpoints and the admin token, which is kept in the browser tab only. |

| | |
|---|---|
| ![Playground](docs/screenshots/02-playground.png) | ![Failure lab](docs/screenshots/05-failure-lab.png) |
| ![Routing intelligence](docs/screenshots/04-routing-intelligence.png) | ![Benchmarks](docs/screenshots/06-benchmarks.png) |
| ![Topology](docs/screenshots/03-topology.png) | ![Request trace](docs/screenshots/07-request-trace.png) |
| ![Sign-in](docs/screenshots/00-sign-in.png) | ![Settings](docs/screenshots/08-settings.png) |

These screenshots come from the running application with authentication enabled. The Playwright suite captures them with `SCREENSHOTS=1 E2E_API_TOKEN=… E2E_ADMIN_TOKEN=… npm run e2e`.

**Live updates.** The browser connects to `/ws/events`. Every event carries a monotonically increasing `seq`.

- On connect, the server sends a `hello` with an overview snapshot.
- The client drops duplicate and out-of-order events.
- It reconnects with exponential backoff and asks for `?after=<last seq>` so missed events are replayed from the ring buffer.
- While the socket is down, the UI falls back to polling and shows the state in the top bar.

---

## Routing strategies and scoring

**`kv_aware`** ranks nodes by this score:

```
score = affinity·prefix_affinity + α·free_kv_ratio − β·load_ratio − γ·uncertainty·cache_pressure − δ·stale_penalty
```

The default weights are α=1.0, β=0.25, γ=1.0, δ=2.0 and affinity=0.5. The terms are:

| Term | Meaning |
|---|---|
| `free_kv_ratio` | 1 − kv_used/kv_capacity |
| `cache_pressure` | kv_used/kv_capacity |
| `load_ratio` | active_requests/max_active_requests |
| `prefix_affinity` | 1 if `hash(session_id or prompt prefix) % n` points to this node, otherwise 0 |

`prefix_affinity` is a **hash heuristic** for session stickiness. It is **not** a measured prefix-cache hit. Uncertain requests are pushed away from nodes whose caches are under pressure.

The engine returns each term's signed contribution. The UI draws those values. It does not compute its own.

**`least_loaded`** scores `−load_ratio − stale_penalty`.

**`round_robin`** uses a global rotation and skips unhealthy nodes.

**Explanations** ("Why was this node selected?") are generated on the server by `kv_router/explain.py`, using only that request's scores, node snapshot and attempt log. They are not model-written.

---

## Python / Rust scoring

`rust_scorer/` is an actix-web service.

- `POST /score` implements the same KV-aware formula, including the affinity term, and returns per-term contributions.
- `GET /health` reports the version, uptime and request count.
- It has 4 unit tests (`cargo test`).

The router uses Rust for `kv_aware` scoring when `rust_scorer.enabled` is true and the service is reachable.

- **Hard timeout.** Each scoring call and each health check is bounded by `rust_scorer.timeout_s` (default 2 s), enforced with `asyncio.wait_for` around the HTTP call. A scorer that accepts the connection and never answers, or answers very slowly, cannot hold a request longer than that.
- **Circuit breaker.**
  - After `failure_threshold` consecutive failures (default 3), the router stops calling Rust for `cooldown_s` (default 10 s); those requests are scored in Python straight away.
  - After the cooldown, one request tries Rust again. If it succeeds, or a background health check succeeds, the circuit closes. If it fails, the circuit opens again.
- **Configurable fallback.** `rust_scorer.on_failure` (or `KVROUTE_RUST_ON_FAILURE`) can be:
  - `python` (default): score the request in Python with the same formula;
  - `reject`: return 503 when Rust can't score.
- **Observable.**
  - Each request records `scoring.scorer`, `rust_attempted` and `rust_error`. A skipped call shows as `rust_error: "skipped: circuit open …"`.
  - `/api/rust/health` and the Settings page show the circuit state, consecutive failures, timeouts, skipped calls and fallback count.
  - `rust.circuit_opened` and `rust.circuit_closed` events appear in the live feed.
- **Not exposed.** The scorer has no authentication of its own. It listens on 127.0.0.1 by default (`RUST_SCORER_HOST`), and Docker keeps it on the internal network.

The UI shows **"Scored in Rust"** only when `scoring.scorer == "rust"` for that request. The tests in `tests/test_rust_integration.py` launch the real Rust binary and check:

- Rust and Python scores agree to 1e-6;
- killing Rust makes the router fall back to Python;
- turning Rust off at runtime makes the router use Python.

`least_loaded` and `round_robin` are always scored in Python.

---

## API

The original contracts are unchanged, with new fields only added:

| Method | Path | Notes |
|---|---|---|
| POST | `/generate` | Body: `prompt` (1–32000 chars), `max_tokens` (1–8192), `temperature` (0–2), `routing_strategy?`, `session_id?`. The response adds `request_id`, `routing_strategy`, `scoring`, `attempts`, `fallback`, `router_latency_ms`, `upstream_latency_ms`, `backend`, `timeline` and `explanation`. Returns 503 when no node can serve. |
| GET | `/health` | Router status, node counts, weights and `backend_mode`. When authentication is enabled, unauthenticated callers get only `{"status":"ok","auth":"required"}`, for container healthchecks. |
| GET | `/metrics/router` | Counters, averages and per-node selections. |

Platform API:

| Method | Path | |
|---|---|---|
| GET | `/api/auth/session` | **Public.** Whether authentication is enabled and the caller's role. |
| POST | `/api/auth/ws-ticket` | One-time, 30-second ticket for `/ws/events?ticket=`. |
| GET | `/api/overview` | Everything the overview page needs, in one call. |
| GET | `/api/nodes`, `/api/nodes/{name\|url}` | Node state, stats, KV history and recent requests. |
| GET | `/api/nodes/{id}/health`, `/api/nodes/{id}/metrics` | |
| POST | `/api/routing/preview` | Dry-run scoring. Nothing is forwarded or recorded. |
| GET | `/api/routing/decisions` | Recent decisions. |
| GET/DELETE | `/api/requests`, GET `/api/requests/{id}` | Filters: `strategy`, `node`, `status`, `source`, `since`, `q`, `limit`, `offset`. |
| GET | `/api/rust/health` | Forces a health check. |
| GET | `/api/events` | Recent events. |
| WS | `/ws/events` | Live events. `?after=<seq>` replays. `?ticket=` is required when authentication is enabled. |
| GET/POST | `/api/benchmarks`, `/api/benchmarks/current`, `/api/benchmarks/{id}`, `/api/benchmarks/cancel`, `/api/benchmarks/workloads` | Only one run at a time; a second start returns 409. |
| GET/PATCH | `/api/config` | Runtime-safe settings, validated. Secrets are never returned. |
| GET/POST/PATCH | `/api/simulation`, `/api/simulation/nodes/{id}` (+ `/disable`, `/restore`, `/inject-failure`), `/api/simulation/reset`, `/api/simulation/burst` | Mock backend only. See below. |

Every response has an `X-Request-ID` header. Logs are written as JSON lines; see [Authentication and security](#authentication-and-security) for what is protected.

---

## Configuration

`kv_router/config.yaml` holds the defaults. Environment variables override them:

| Variable | Effect |
|---|---|
| `KVROUTE_CONFIG` | Path to another YAML config. |
| `KVROUTE_NODES` | Comma list of `url` or `name=url`. |
| `KVROUTE_BACKEND` | `mock` (default) or `vllm`. |
| `KVROUTE_VLLM_MODEL` | Model name for `/v1/completions`. The default is the first one from `/v1/models`. |
| `KVROUTE_RUST_SCORER_URL`, `KVROUTE_RUST_SCORER_ENABLED` | Rust scorer settings. |
| `KVROUTE_SIMULATION_ENABLED` | Enables the failure-simulation endpoints. They are always off for non-mock backends. |
| `KVROUTE_API_TOKEN`, `KVROUTE_ADMIN_TOKEN` | Bearer tokens (at least 16 characters, and different from each other). Setting either one enables authentication. `*_FILE` variants read the value from a file. |
| `KVROUTE_REQUIRE_AUTH` | Refuse to start without a token. |
| `KVROUTE_ALLOWED_HOSTS` | Host names the router answers to. Default `localhost,127.0.0.1,::1`; `*.example.com` wildcards are allowed; `*` disables the check. |
| `KVROUTE_TRUSTED_PROXIES` | IPs, CIDRs or hostnames whose `X-Forwarded-For` header is trusted for client identification. |
| `KVROUTE_MAX_INFLIGHT` | Concurrent `/generate` requests allowed before the router returns 429 (default 256). |
| `KVROUTE_RUST_ON_FAILURE` | `python` (default) or `reject`. |
| `MOCK_ADMIN_TOKEN` | Token for the mock nodes' `/admin/*` endpoints. |
| `KVROUTE_DB_PATH` | SQLite file. |
| `KVROUTE_SELF_URL` | URL the benchmark runner uses to call `/generate`. |
| `KVROUTE_CORS_ORIGINS` | Comma list of allowed origins. |
| `KVROUTE_SERVE_FRONTEND`, `KVROUTE_FRONTEND_DIST` | Serve the built console from the router. |

---

## vLLM backend

Set `KVROUTE_BACKEND=vllm` and point `KVROUTE_NODES` at vLLM OpenAI-compatible servers:

```bash
vllm serve Qwen/Qwen2.5-0.5B-Instruct --port 8001        # on each GPU host
KVROUTE_BACKEND=vllm KVROUTE_NODES=w1=http://gpu1:8001,w2=http://gpu2:8001 \
  .venv/bin/uvicorn kv_router.router:app --port 8000
# or: VLLM_NODES=... docker compose -f docker-compose.yml -f docker-compose.vllm.yml up --build router rust-scorer frontend
```

The `VLLMBackend` in `kv_router/backends.py` does the following:

- It reads the Prometheus `/metrics` endpoint:
  - `vllm:kv_cache_usage_perc` (or the older `vllm:gpu_cache_usage_perc`) becomes KV utilisation in percent;
  - `num_requests_running` becomes active requests;
  - `num_requests_waiting` is shown as the queue;
  - prefix-cache hit rate is shown only when vLLM exposes the counters.
- It generates through `POST /v1/completions`.

In vLLM mode the UI shows the model's real output without the mock notice, and the simulation endpoints return 403.

**Verification status:** the vLLM adapter is covered by unit tests that parse real vLLM metric text and use a mocked `/v1/completions`. It has **not** been run against a live vLLM server in this repository, because no GPU was available.

---

## Authentication and security

### Model

| Credential | Role | Can do |
|---|---|---|
| none, and no tokens configured | open local-dev mode | everything. The router logs a warning at startup and the Settings page shows one. Only use this on 127.0.0.1. |
| `KVROUTE_API_TOKEN` | viewer | read every `/api/*` endpoint, `/metrics/router`, `/generate`, live events |
| `KVROUTE_ADMIN_TOKEN` | admin | everything above, plus simulation, config changes, benchmarks, deleting history |

Once either token is set, protection is **default-deny**:

- Every `/api/*` path (except `/api/auth/session`), `/generate`, `/metrics/router` and `/ws/events` needs a valid token. That includes request history, which holds prompts and responses.
- Anonymous or wrong tokens get **401**; a viewer token on an admin action gets **403**.
- The test suite enumerates every route, so a newly added endpoint fails the tests unless it's protected or explicitly listed as public.

**REST.** Send `Authorization: Bearer <token>`. `X-Admin-Token` is still accepted for backward compatibility. Tokens are compared in constant time (`hmac.compare_digest`).

**WebSocket.** Browsers can't set headers on a WebSocket, so the console first calls `POST /api/auth/ws-ticket` (an authenticated request) and connects with `?ticket=`.

- Tickets are random (256-bit), single-use, and expire after 30 s.
- The router validates the ticket, the `Host` and the `Origin` **before** it accepts the socket. A rejected handshake gets HTTP 403 and never sees any data.

**Browser.**

- The console shows a sign-in screen when authentication is enabled.
- The token is stored in `sessionStorage`: scoped to the tab, cleared when the tab closes, never written to cookies, `localStorage` or URLs.
- Any 401 returns you to the sign-in screen.
- The page is served with a strict Content-Security-Policy (`default-src 'self'`, no inline scripts), plus `X-Frame-Options: DENY`, `nosniff` and `Referrer-Policy: no-referrer`. API responses are `Cache-Control: no-store`.

### Other protections

- **DNS rebinding.** The router answers only for host names in `KVROUTE_ALLOWED_HOSTS` (default `localhost`, `127.0.0.1`, `::1`). Other `Host` headers get 400 on both HTTP and WebSocket. If you serve the console under a domain, add it.
- **Cross-site requests.** Browser `POST`/`PUT`/`PATCH`/`DELETE` and WebSockets whose `Origin` host differs from the `Host` get 403. This defends against CSRF; it is **not** authentication.
- **CORS** is off unless you set `KVROUTE_CORS_ORIGINS`. Then only those origins and the methods and headers the console needs are allowed, without credentials.
- **Brute force.** After 20 failed authentication attempts per client per minute, further attempts get 429.
  - The client is the TCP peer, unless the peer is in `KVROUTE_TRUSTED_PROXIES`; then it's the last `X-Forwarded-For` hop. Docker trusts the `frontend` nginx.
  - Untrusted clients can't spoof `X-Forwarded-For`.
- **Limits.**
  - Request bodies over 1 MiB get 413 (also enforced by nginx).
  - Concurrent `/generate` requests are capped (`KVROUTE_MAX_INFLIGHT`, default 256); over the cap, the router returns 429.
  - Input fields are validated with bounds.
  - There is **no per-user request-rate limit**; put a gateway in front for that.
- **Secrets.**
  - Tokens come only from environment variables or `*_FILE` files. `.env`, `*.token` and `secrets/` are git-ignored.
  - `/api/config` reports only *whether* tokens are configured.
  - Tokens shorter than 16 characters, or an API token identical to the admin token, stop the router from starting.
- **Logs.**
  - The router's access log records the path only, with no query string or body.
  - `ticket=`/`token=` values are redacted, including in uvicorn's WebSocket handshake lines.
  - nginx logs `$uri`, not the full request line.
  - Failed authentication is logged as `auth_failed`, with the client address and no credential.
  - Prompts are stored in SQLite (the request history), not in logs.
- **API schema.** `/docs`, `/redoc` and `/openapi.json` are served only in open local-development mode. With authentication enabled they return 404. The router sends no `Server` banner.
- **Proxy upstream.** The nginx container resolves `router` through Docker's DNS on each request, not once at startup. A recreated router container that comes back on a new IP is picked up within 5 s instead of leaving the console with 502s. The container is healthy only when nginx can reach the router.

### Recommended settings outside localhost

```bash
KVROUTE_API_TOKEN=<random>       KVROUTE_ADMIN_TOKEN=<different random>
KVROUTE_REQUIRE_AUTH=true        KVROUTE_SIMULATION_ENABLED=false
KVROUTE_ALLOWED_HOSTS=kvroute.example.com
KVROUTE_BIND=0.0.0.0             # only with the above set, and behind TLS
```

KVRoute does not terminate TLS. Put it behind a TLS-terminating proxy; bearer tokens over plain HTTP can be read by anyone on the network path.

---

## Failure simulation

The Failure Lab changes the **real behaviour of the mock node processes** through their `/admin/state` and `/admin/reset` APIs. It can:

- force 503s (`down`), which the health poller detects;
- set a generation failure probability, so `/metrics` stays healthy and the router finds out only when a forward fails, which is how fallback is shown;
- change KV usage, base load and jitter.

The router then discovers these changes the same way it would in production.

- The simulation endpoints exist only when `simulation.enabled` is true **and** every node uses the mock backend. Otherwise they return 403.
- They require the admin role when authentication is enabled.
- The mock nodes' own admin API takes an optional `MOCK_ADMIN_TOKEN`. In Docker it isn't published.

---

## Benchmarks

Benchmarks send **real HTTP requests** to the router's `/generate`. They are tagged with `X-KVRoute-Source: benchmark`, so they appear in metrics and the Request Explorer.

You can start one in two ways:

- from the console, which calls `POST /api/benchmarks`;
- from the CLI:

```bash
.venv/bin/python benchmark.py --requests 30 --concurrency 4 --workload default --strategies kv_aware,least_loaded,round_robin
```

Workloads:

| Workload | Description |
|---|---|
| `default` | The 5 prompts from the original script. |
| `short_chat` | Short chat prompts. |
| `long_context` | Long-context prompts. |
| `single_session` | One session, to exercise affinity. |

By default, *isolate strategies* clears degrade windows before each strategy so that one strategy's failures don't bias the next. An optional failure condition puts a node down or makes it fail during the run, and the node is restored afterwards.

Against mock nodes the numbers measure **routing behaviour**: distribution, fallback rate and router overhead on top of a simulated 50–200 ms delay. They are **not** LLM inference performance. The UI says so on every mock run. The baseline output of the original benchmark is in `docs/baseline_benchmark_original.txt`.

---

## Testing

```bash
# Backend: unit, API, WebSocket and real Rust-binary integration (88 tests, including 29 security tests)
.venv/bin/python -m pytest -q

# Rust scorer unit tests (4)
(cd rust_scorer && cargo test)

# Frontend: component, API-client, sign-in and LiveSocket tests (vitest + Testing Library; 20 tests)
(cd frontend && npm test)

# End-to-end against a running stack (Playwright + Chromium; 9 tests, one of which is skipped per mode)
scripts/run_local.sh && (cd frontend && npm run build && npx playwright install chromium && npm run e2e)
# against an authenticated stack (tokens come from the environment, never from files in the repo):
E2E_API_TOKEN=$KVROUTE_API_TOKEN E2E_ADMIN_TOKEN=$KVROUTE_ADMIN_TOKEN npm run e2e
```

The e2e suite covers:

1. Startup and backend health.
2. Navigation across all 8 pages.
3. Node registration.
4. The WebSocket connection.
5. A playground request and its routing result.
6. The guided failure scenario, from injected failure to 503, degraded and fallback.
7. A benchmark run through the UI, checked against the API.
8. Live metric updates without a reload.
9. The request trace drawer.
10. With tokens: anonymous API calls get 401; the console requires sign-in and rejects a wrong token; a viewer token works, including the ticketed WebSocket, but its admin actions are refused; sign-out works.
11. Without tokens: open mode needs no sign-in and shows the warning.

---

## Repository layout

```
kv_router/            router package
  router.py           FastAPI app factory + endpoints (original contracts kept)
  engine.py           RoutingEngine: score → forward → fallback, traces, Rust status
  scoring.py          strategy scoring + per-term contributions
  uncertainty.py      heuristic uncertainty estimator (original)
  node_registry.py    health polling, status classification, stats, KV history
  backends.py         MockBackend / VLLMBackend (Prometheus parsing, /v1/completions)
  events.py           seq-numbered event bus for /ws/events
  store.py            SQLite request traces + benchmark runs
  explain.py          trace-derived explanations
  benchmarking.py     benchmark core shared by benchmark.py and the API
  bench_manager.py    one-at-a-time benchmark runner with progress events
  simulation.py       mock-node failure simulation (guarded)
  config.py, config.yaml, metrics.py, models.py, logging_utils.py
rust_scorer/          actix-web scoring service (+ Dockerfile)
mock_node.py          mock inference node with admin API
benchmark.py          CLI benchmark
frontend/             React + TypeScript + Vite console (+ Dockerfile, nginx.conf)
  src/pages/          the 8 pages
  src/components/     shared UI, charts, topology, ranking, traces
  src/services/       API client, LiveSocket
  e2e/                Playwright tests
tests/                pytest suite
scripts/              run_local.sh / stop_local.sh
docker-compose.yml    full mock stack;  docker-compose.vllm.yml  optional vLLM override
```

---

## Limitations

- **Mock nodes are not LLMs.** Their KV usage and load are synthetic, and their text is a template. Latency is the simulated delay plus real router and network overhead.
- **The vLLM integration has not been run against a live vLLM server** here. It is covered only by unit tests with recorded metric text and mocked completions.
- `prefix_affinity` is a hash heuristic for stickiness, not a measured prefix-cache hit. The uncertainty estimator is a lexical heuristic, not a model-based confidence.
- State is per process: metrics and node stats are in memory and reset on restart, and traces and benchmarks are in a local SQLite file. Running several router replicas would need shared state, which is not implemented.
- There is no streaming generation.
- While the Rust circuit breaker is still closed, each KV-aware request can wait up to `rust_scorer.timeout_s` (2 s) before scoring in Python. With the default threshold of 3, that's at most 3 slow requests before the router stops calling Rust for the cooldown.
- `fallbacks_total` keeps the original meaning: one count per failed forward attempt. `fallback_requests` counts requests where a failed attempt was followed by another candidate, on both the success and failure paths.
- Live events: the browser resyncs when the router restarts. Events older than the 500-event ring buffer can't be replayed after a long disconnect; the page refreshes its snapshot on reconnect instead. `/generate` returns the full response.
- **Security has been tested but not audited.** The protections above are covered by automated tests (see Testing). There has been no external review or penetration test, and KVRoute should not be considered production-ready.
- There is no TLS, no per-user rate limit, no token rotation without a restart, and no per-user accounts or audit trail. There are two shared tokens.
- Brute-force limits, WebSocket tickets and metrics are kept in memory per process.
- Benchmarks run inside the router process, so on one machine they compete with it for CPU. Results compare strategies; they don't measure capacity.
