#!/usr/bin/env bash
# Start the full KVRoute stack locally without Docker:
#   3 mock nodes (8101-8103), Rust scorer (9000), router (8000).
# Frontend: `cd frontend && npm run dev` (http://localhost:5173), or build it
# (`npm run build`) and the router serves it at http://localhost:8000.
set -euo pipefail
cd "$(dirname "$0")/.."
PY=${PYTHON:-.venv/bin/python}
export PYTHONUNBUFFERED=1
LOG_DIR=${LOG_DIR:-.run}
mkdir -p "$LOG_DIR"

if [ ! -x rust_scorer/target/release/rust_scorer ]; then
  (cd rust_scorer && cargo build --release)
fi

start() { local name=$1; shift; nohup "$@" >"$LOG_DIR/$name.log" 2>&1 & echo $! >"$LOG_DIR/$name.pid"; echo "started $name (pid $!)"; }

NODE_NAME=node1 FAILURE_RATE=0.0 KV_USED_MB_BASE=1200 ACTIVE_REQUESTS_BASE=2 start node1 "$PY" -m uvicorn mock_node:app --port 8101 --log-level warning
NODE_NAME=node2 FAILURE_RATE=0.3 KV_USED_MB_BASE=2200 ACTIVE_REQUESTS_BASE=4 start node2 "$PY" -m uvicorn mock_node:app --port 8102 --log-level warning
NODE_NAME=node3 FAILURE_RATE=0.0 KV_USED_MB_BASE=3200 ACTIVE_REQUESTS_BASE=1 start node3 "$PY" -m uvicorn mock_node:app --port 8103 --log-level warning
start rust_scorer rust_scorer/target/release/rust_scorer
KVROUTE_DB_PATH=${KVROUTE_DB_PATH:-$LOG_DIR/kvroute.db} start router "$PY" -m uvicorn kv_router.router:app --port 8000 --log-level warning

for _ in $(seq 1 40); do curl -sf localhost:8000/health >/dev/null && break; sleep 0.25; done
echo "router: http://localhost:8000   (stop with scripts/stop_local.sh)"
