"""CLI benchmark against a running router.

Defaults reproduce the original script: 30 sequential requests per strategy
over the original 5 prompts. Add --concurrency / --requests / --workload to
change the load shape. Results reflect the configured backend: with mock
nodes they measure routing behaviour, not model inference performance.

    python benchmark.py
    python benchmark.py --requests 100 --concurrency 8 --strategies kv_aware round_robin
"""
from __future__ import annotations

import argparse
import os
import asyncio
import json

import httpx

from kv_router.benchmarking import WORKLOADS, run_strategy

STRATEGIES = ["kv_aware", "least_loaded", "round_robin"]


def auth_headers(args: argparse.Namespace) -> dict[str, str]:
    """Bearer token from --token-file or KVROUTE_API_TOKEN (never a CLI argument,
    which would be visible in the process list and shell history)."""
    token = None
    if args.token_file:
        with open(args.token_file, encoding="utf-8") as f:
            token = f.read().strip()
    token = token or os.getenv("KVROUTE_API_TOKEN") or os.getenv("KVROUTE_ADMIN_TOKEN")
    return {"Authorization": f"Bearer {token}"} if token else {}


async def main_async(args: argparse.Namespace) -> None:
    async with httpx.AsyncClient(timeout=30.0) as client:
        for strategy in args.strategies:
            print(f"\n=== Running strategy={strategy} ===")

            def progress(p):
                r = p["last"]
                if args.verbose:
                    print(json.dumps({k: r.get(k) for k in ("index", "ok", "selected_node", "tried_nodes", "uncertainty", "latency_ms")}))

            result = await run_strategy(
                client, args.router, strategy, args.requests, args.concurrency, args.workload, progress,
                headers={**auth_headers(args), "X-KVRoute-Source": "benchmark"},
            )
            print(f"\n=== Summary strategy={strategy} ===")
            for key in (
                "total_requests", "failed_requests", "fallback_requests", "avg_latency_ms", "p50_latency_ms",
                "p95_latency_ms", "p99_latency_ms", "throughput_rps",
            ):
                print(f"{key}: {result[key]}")
            print("selected_counts:")
            for node, count in sorted(result["selection_distribution"].items()):
                print(f"  {node}: {count}")

        response = await client.get(args.router.rstrip("/") + "/metrics/router")
        print("\n=== Router Metrics Snapshot ===")
        print(response.text)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--router", default="http://localhost:8000")
    parser.add_argument("--requests", type=int, default=30)
    parser.add_argument("--concurrency", type=int, default=1)
    parser.add_argument("--workload", choices=sorted(WORKLOADS), default="default")
    parser.add_argument("--strategies", nargs="+", choices=STRATEGIES, default=STRATEGIES)
    parser.add_argument("--token-file", help="file containing the API token (default: $KVROUTE_API_TOKEN)")
    parser.add_argument("-v", "--verbose", action="store_true")
    asyncio.run(main_async(parser.parse_args()))


if __name__ == "__main__":
    main()
