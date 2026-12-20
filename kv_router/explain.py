"""Human-readable explanations generated strictly from a routing trace.

Nothing here re-scores or invents signals: every statement is derived from
the ranked candidate list, the attempt log and the node snapshot that the
routing engine actually used.
"""
from __future__ import annotations

from typing import Any

TERM_LABELS = {
    "prefix_affinity": "session/prefix affinity (hash heuristic)",
    "free_kv": "free KV-cache capacity",
    "load": "active request load",
    "uncertainty_x_pressure": "uncertainty × cache pressure penalty",
    "stale_penalty": "stale-metrics penalty",
}


def _name(url: str, names: dict[str, str]) -> str:
    return names.get(url, url)


def explain(trace: dict[str, Any], names: dict[str, str]) -> list[str]:
    ranked: list[dict] = trace.get("routing_scores") or []
    attempts: list[dict] = trace.get("attempts") or []
    strategy = trace.get("strategy")
    selected = trace.get("selected_node")
    out: list[str] = []
    if not ranked:
        return ["No candidates were scored."]

    scoring = trace.get("scoring") or {}
    unhealthy = [r for r in ranked if not r.get("healthy")]
    eligible = [r for r in ranked if r.get("healthy")]

    if strategy == "kv_aware":
        scorer = scoring.get("scorer", "python")
        line = f"KV-aware scoring ran in {'Rust' if scorer == 'rust' else 'Python'}"
        if scoring.get("rust_attempted") and scorer == "python":
            line += f" (Rust scorer failed: {scoring.get('rust_error')}; Python fallback used)"
        elif not scoring.get("rust_enabled"):
            line += " (Rust scorer disabled in configuration)"
        out.append(line + ".")
        if eligible:
            top = eligible[0]
            out.append(
                f"{_name(top['node_url'], names)} ranked highest among healthy candidates with score {top['score']:.4f}."
            )
            if len(eligible) > 1:
                runner = eligible[1]
                diffs = []
                for key, label in TERM_LABELS.items():
                    a = top.get("contributions", {}).get(key)
                    b = runner.get("contributions", {}).get(key)
                    if a is None or b is None:
                        continue
                    d = a - b
                    if abs(d) >= 1e-4:
                        diffs.append((abs(d), d, label))
                diffs.sort(reverse=True)
                margin = top["score"] - runner["score"]
                if diffs:
                    parts = [f"{label} {'+' if d > 0 else '−'}{abs(d):.4f}" for _, d, label in diffs[:3]]
                    out.append(
                        f"Margin over {_name(runner['node_url'], names)}: {margin:.4f}. Largest differences: "
                        + "; ".join(parts)
                        + "."
                    )
            u = top.get("uncertainty")
            if u is not None:
                out.append(
                    f"Request uncertainty {u:.3f} scales the cache-pressure penalty: busier caches are penalised more for uncertain requests."
                )
    elif strategy == "least_loaded":
        if eligible:
            top = eligible[0]
            out.append(
                f"Least-loaded picks the healthy node with the lowest active-request load ratio: "
                f"{_name(top['node_url'], names)} at {top['load_ratio']:.3f}."
            )
            others = ", ".join(f"{_name(r['node_url'], names)} {r['load_ratio']:.3f}" for r in eligible[1:])
            if others:
                out.append(f"Other healthy candidates: {others}.")
    elif strategy == "round_robin":
        order = " → ".join(_name(r["node_url"], names) for r in ranked)
        out.append(f"Round-robin rotation for this request: {order}. KV and load signals are ignored.")
        if ranked and not ranked[0].get("healthy"):
            out.append(f"{_name(ranked[0]['node_url'], names)} was next in rotation but unhealthy, so it was skipped.")

    if unhealthy:
        out.append(
            "Skipped as unhealthy: " + ", ".join(_name(r["node_url"], names) for r in unhealthy) + "."
        )

    failed = [a for a in attempts if not a.get("ok")]
    for a in failed:
        out.append(
            f"Attempt on {_name(a['node_url'], names)} failed ({a.get('error') or 'error'}); node marked degraded and the next candidate was tried."
        )
    if selected:
        out.append(f"Request served by {_name(selected, names)}" + (" after fallback." if failed else "."))
    else:
        out.append("No candidate could serve the request.")
    return out
