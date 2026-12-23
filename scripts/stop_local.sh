#!/usr/bin/env bash
cd "$(dirname "$0")/.."
for f in .run/*.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null; rm -f "$f"; done
# sweep strays from earlier runs
pkill -f "rust_scorer/target/release/rust_scorer" 2>/dev/null
pkill -f "uvicorn mock_node:app" 2>/dev/null
pkill -f "uvicorn kv_router.router:app" 2>/dev/null
echo stopped
