"""SQLite persistence for request traces and benchmark runs.

Writes are tiny and serialised with a lock; sqlite3 in WAL mode keeps reads
cheap. This is deliberately simple single-node storage, not a metrics TSDB.
"""
from __future__ import annotations

import json
import sqlite3
import threading
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS requests (
    request_id TEXT PRIMARY KEY,
    ts REAL NOT NULL,
    status TEXT NOT NULL,
    strategy TEXT NOT NULL,
    scorer TEXT,
    selected_node TEXT,
    tried_nodes TEXT NOT NULL,
    fallback INTEGER NOT NULL,
    uncertainty REAL,
    router_latency_ms REAL,
    upstream_latency_ms REAL,
    prompt_preview TEXT,
    session_id TEXT,
    source TEXT NOT NULL,
    error TEXT,
    trace TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts DESC);

CREATE TABLE IF NOT EXISTS benchmarks (
    run_id TEXT PRIMARY KEY,
    created_ts REAL NOT NULL,
    status TEXT NOT NULL,
    backend TEXT NOT NULL,
    config TEXT NOT NULL,
    results TEXT,
    error TEXT
);
"""


class Store:
    def __init__(self, path: str) -> None:
        self.path = path
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        if path != ":memory:":
            self._conn.execute("PRAGMA journal_mode=WAL")
        self._conn.executescript(SCHEMA)
        # A run still marked "running" was interrupted by a previous router exit.
        self._conn.execute(
            "UPDATE benchmarks SET status = 'failed', error = 'interrupted: router stopped during the run' WHERE status = 'running'"
        )
        self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # ----- requests -----------------------------------------------------
    def save_request(self, trace: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                """INSERT OR REPLACE INTO requests VALUES
                (:request_id,:ts,:status,:strategy,:scorer,:selected_node,:tried_nodes,:fallback,:uncertainty,
                 :router_latency_ms,:upstream_latency_ms,:prompt_preview,:session_id,:source,:error,:trace)""",
                {
                    "request_id": trace["request_id"],
                    "ts": trace["ts"],
                    "status": trace["status"],
                    "strategy": trace["strategy"],
                    "scorer": trace.get("scoring", {}).get("scorer") if trace.get("scoring") else None,
                    "selected_node": trace.get("selected_node"),
                    "tried_nodes": json.dumps(trace.get("tried_nodes", [])),
                    "fallback": int(bool(trace.get("fallback"))),
                    "uncertainty": trace.get("uncertainty"),
                    "router_latency_ms": trace.get("router_latency_ms"),
                    "upstream_latency_ms": trace.get("upstream_latency_ms"),
                    "prompt_preview": trace.get("prompt_preview"),
                    "session_id": trace.get("session_id"),
                    "source": trace.get("source", "api"),
                    "error": trace.get("error"),
                    "trace": json.dumps(trace),
                },
            )
            self._conn.commit()

    def list_requests(
        self,
        *,
        limit: int = 100,
        offset: int = 0,
        strategy: str | None = None,
        node: str | None = None,
        status: str | None = None,
        source: str | None = None,
        since_ts: float | None = None,
        search: str | None = None,
    ) -> tuple[list[dict[str, Any]], int]:
        where, params = [], []
        if strategy:
            where.append("strategy = ?")
            params.append(strategy)
        if node:
            where.append("(selected_node = ? OR tried_nodes LIKE ?)")
            params += [node, f'%"{node}"%']
        if status:
            where.append("status = ?")
            params.append(status)
        if source:
            where.append("source = ?")
            params.append(source)
        if since_ts is not None:
            where.append("ts >= ?")
            params.append(since_ts)
        if search:
            where.append("(request_id LIKE ? OR prompt_preview LIKE ? OR session_id LIKE ?)")
            params += [f"%{search}%"] * 3
        clause = f"WHERE {' AND '.join(where)}" if where else ""
        cols = (
            "request_id, ts, status, strategy, scorer, selected_node, tried_nodes, fallback, uncertainty,"
            " router_latency_ms, upstream_latency_ms, prompt_preview, session_id, source, error"
        )
        with self._lock:
            total = self._conn.execute(f"SELECT COUNT(*) FROM requests {clause}", params).fetchone()[0]
            rows = self._conn.execute(
                f"SELECT {cols} FROM requests {clause} ORDER BY ts DESC LIMIT ? OFFSET ?", [*params, limit, offset]
            ).fetchall()
        items = []
        for r in rows:
            d = dict(r)
            d["tried_nodes"] = json.loads(d["tried_nodes"])
            d["fallback"] = bool(d["fallback"])
            items.append(d)
        return items, total

    def get_request(self, request_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT trace FROM requests WHERE request_id = ?", (request_id,)).fetchone()
        return json.loads(row[0]) if row else None

    def node_request_history(self, node_url: str, limit: int = 20) -> list[dict[str, Any]]:
        items, _ = self.list_requests(limit=limit, node=node_url)
        return items

    def clear_requests(self) -> None:
        with self._lock:
            self._conn.execute("DELETE FROM requests")
            self._conn.commit()

    # ----- benchmarks ---------------------------------------------------
    def save_benchmark(self, run: dict[str, Any]) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT OR REPLACE INTO benchmarks VALUES (?,?,?,?,?,?,?)",
                (
                    run["run_id"],
                    run["created_ts"],
                    run["status"],
                    run["backend"],
                    json.dumps(run["config"]),
                    json.dumps(run.get("results")) if run.get("results") is not None else None,
                    run.get("error"),
                ),
            )
            self._conn.commit()

    def list_benchmarks(self, limit: int = 50) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM benchmarks ORDER BY created_ts DESC LIMIT ?", (limit,)
            ).fetchall()
        out = []
        for r in rows:
            d = dict(r)
            d["config"] = json.loads(d["config"])
            d["results"] = json.loads(d["results"]) if d["results"] else None
            out.append(d)
        return out

    def get_benchmark(self, run_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute("SELECT * FROM benchmarks WHERE run_id = ?", (run_id,)).fetchone()
        if not row:
            return None
        d = dict(row)
        d["config"] = json.loads(d["config"])
        d["results"] = json.loads(d["results"]) if d["results"] else None
        return d
