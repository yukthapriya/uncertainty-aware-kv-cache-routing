"""Configuration loading.

`kv_router/config.yaml` remains the source of truth. Environment variables
override selected values so the same image runs locally and in Docker:

  KVROUTE_CONFIG               path to an alternative YAML file
  KVROUTE_NODES                comma list of node URLs, optionally `name=url`
  KVROUTE_BACKEND              default backend for nodes: mock | vllm
  KVROUTE_VLLM_MODEL           model name sent to vLLM /v1/completions
  KVROUTE_RUST_SCORER_URL      Rust scorer /score URL
  KVROUTE_RUST_SCORER_ENABLED  true | false
  KVROUTE_SIMULATION_ENABLED   true | false (failure lab; forced off for vLLM)
  KVROUTE_API_TOKEN            bearer token for read access, /generate, live events
  KVROUTE_ADMIN_TOKEN          bearer token for everything incl. simulation/config/benchmarks
                               (either one set => authentication enabled; *_FILE variants supported)
  KVROUTE_REQUIRE_AUTH         refuse to start without a token (recommended for any non-local deployment)
  KVROUTE_ALLOWED_HOSTS        comma list of accepted Host names (DNS-rebinding protection)
  KVROUTE_TRUSTED_PROXIES      IPs / CIDRs / hostnames whose X-Forwarded-For is trusted
  KVROUTE_MAX_INFLIGHT         max concurrent /generate requests before 429
  KVROUTE_DB_PATH              SQLite file for request + benchmark history
  KVROUTE_SELF_URL             URL the benchmark runner uses to reach /generate
  KVROUTE_CORS_ORIGINS         comma list of allowed browser origins
"""
from __future__ import annotations

import copy
import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from kv_router.security import SecuritySettings, load_security_settings

import yaml

DEFAULT_CONFIG_PATH = Path(__file__).with_name("config.yaml")


@dataclass
class NodeSpec:
    url: str
    name: str
    backend: str = "mock"  # mock | vllm
    model: str | None = None


@dataclass
class AppConfig:
    raw: dict[str, Any]
    nodes: list[NodeSpec]
    simulation_enabled: bool
    admin_token: str | None
    db_path: str
    self_url: str
    cors_origins: list[str] = field(default_factory=list)
    security: SecuritySettings = field(default_factory=SecuritySettings)

    @property
    def backend_mode(self) -> str:
        kinds = {n.backend for n in self.nodes}
        if kinds == {"mock"}:
            return "mock"
        if kinds == {"vllm"}:
            return "vllm"
        return "mixed"


def _truthy(value: str | None, default: bool) -> bool:
    if value is None:
        return default
    return value.strip().lower() in {"1", "true", "yes", "on"}


def _default_name(url: str, index: int) -> str:
    return f"node{index + 1}"


def _parse_nodes(raw_nodes: list[Any], default_backend: str, default_model: str | None) -> list[NodeSpec]:
    specs: list[NodeSpec] = []
    for i, item in enumerate(raw_nodes):
        if isinstance(item, str):
            if "=" in item and not item.startswith("http"):
                name, url = item.split("=", 1)
            else:
                name, url = _default_name(item, i), item
            specs.append(NodeSpec(url=url.strip().rstrip("/"), name=name.strip(), backend=default_backend, model=default_model))
        elif isinstance(item, dict):
            url = str(item["url"]).rstrip("/")
            specs.append(
                NodeSpec(
                    url=url,
                    name=str(item.get("name") or _default_name(url, i)),
                    backend=str(item.get("backend") or default_backend),
                    model=item.get("model") or default_model,
                )
            )
        else:
            raise ValueError(f"Invalid node entry: {item!r}")
    for spec in specs:
        if spec.backend not in {"mock", "vllm"}:
            raise ValueError(f"Unknown backend {spec.backend!r} for node {spec.url}")
    if len({s.url for s in specs}) != len(specs):
        raise ValueError("Duplicate node URLs in configuration")
    return specs


def load_config(path: str | os.PathLike | None = None, overrides: dict[str, Any] | None = None) -> AppConfig:
    path = Path(path or os.getenv("KVROUTE_CONFIG") or DEFAULT_CONFIG_PATH)
    with open(path, "r", encoding="utf-8") as f:
        raw: dict[str, Any] = yaml.safe_load(f) or {}
    raw = copy.deepcopy(raw)
    if overrides:
        for key, value in overrides.items():
            if isinstance(value, dict) and isinstance(raw.get(key), dict):
                raw[key].update(value)
            else:
                raw[key] = value

    backend_cfg = raw.setdefault("backend", {})
    default_backend = os.getenv("KVROUTE_BACKEND") or backend_cfg.get("default", "mock")
    default_model = os.getenv("KVROUTE_VLLM_MODEL") or backend_cfg.get("vllm_model")

    env_nodes = os.getenv("KVROUTE_NODES")
    raw_nodes = [n for n in env_nodes.split(",") if n.strip()] if env_nodes else raw.get("nodes", [])
    nodes = _parse_nodes(raw_nodes, default_backend, default_model)

    rust = raw.setdefault("rust_scorer", {})
    if os.getenv("KVROUTE_RUST_SCORER_URL"):
        rust["url"] = os.getenv("KVROUTE_RUST_SCORER_URL")
    rust["enabled"] = _truthy(os.getenv("KVROUTE_RUST_SCORER_ENABLED"), bool(rust.get("enabled", False)))
    rust.setdefault("timeout_s", 2.0)
    rust.setdefault("failure_threshold", 3)
    rust.setdefault("cooldown_s", 10.0)
    rust["on_failure"] = os.getenv("KVROUTE_RUST_ON_FAILURE") or rust.get("on_failure", "python")
    if rust["on_failure"] not in {"python", "reject"}:
        raise ValueError("rust_scorer.on_failure must be 'python' or 'reject'")

    router = raw.setdefault("router", {})
    router.setdefault("default_strategy", "kv_aware")
    router.setdefault("vllm_generate_path", "/generate")
    router.setdefault("max_active_requests", 16)

    sim_cfg = raw.setdefault("simulation", {})
    simulation_enabled = _truthy(os.getenv("KVROUTE_SIMULATION_ENABLED"), bool(sim_cfg.get("enabled", True)))
    cfg = AppConfig(
        raw=raw,
        nodes=nodes,
        simulation_enabled=simulation_enabled,
        admin_token=None,
        db_path=os.getenv("KVROUTE_DB_PATH") or raw.get("storage", {}).get("db_path", "kvroute.db"),
        self_url=os.getenv("KVROUTE_SELF_URL") or raw.get("benchmark", {}).get("router_url", "http://127.0.0.1:8000"),
        cors_origins=[o.strip() for o in (os.getenv("KVROUTE_CORS_ORIGINS") or "").split(",") if o.strip()],
        security=load_security_settings(raw),
    )
    cfg.admin_token = cfg.security.admin_token
    # Failure injection drives the mock nodes' admin API; it has no meaning
    # (and must not be reachable) against real vLLM workers.
    if cfg.backend_mode != "mock":
        cfg.simulation_enabled = False
    return cfg
