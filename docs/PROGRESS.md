# KVRoute build progress

Branch: `kvroute-platform`

## Done
- Backend platform (commit 2b23492): config/env, backends (mock + vLLM), engine with traces/timeline/explanations,
  event bus + WS, SQLite store, benchmarks, simulation, Rust parity (affinity + contributions + /health).
- Frontend console (React/TS/Vite/Tailwind v4): 8 pages, LiveSocket with replay, real-data charts.
- Tests: pytest 50, cargo test 4, vitest 15, Playwright e2e 7 (against scripts/run_local.sh stack).
- Docker: Dockerfile (router + mock nodes), rust_scorer/Dockerfile, frontend/Dockerfile + nginx.conf,
  docker-compose.yml (healthchecks, depends_on, configurable ports), docker-compose.vllm.yml (unverified, no GPU).
- README rewritten; screenshots in docs/screenshots (regenerate: `SCREENSHOTS=1 npm run e2e`).

## Not done / known gaps
- vLLM backend never run against a live vLLM server.
- Single-process state (no multi-replica router).
- No streaming generation.
