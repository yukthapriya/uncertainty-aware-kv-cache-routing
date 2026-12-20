import time

import pytest

from kv_router.backends import BackendError, parse_prometheus, vllm_metrics_from_prometheus
from kv_router.metrics import RouterMetrics, percentile
from kv_router.models import NodeMetrics, NodeState, RoutingWeights
from kv_router.node_registry import NodeRegistry
from kv_router.scoring import (
    compute_prefix_affinity,
    next_round_robin_index,
    peek_round_robin_index,
    score_kv_aware,
    score_least_loaded,
)
from kv_router.uncertainty import HeuristicUncertaintyEstimator, LogisticUncertaintyEstimator, build_uncertainty_estimator


def node(url, used, active, cap=8192, healthy=True, stale=False):
    return NodeState(url=url, metrics=NodeMetrics(kv_used_mb=used, kv_capacity_mb=cap, active_requests=active),
                     healthy=healthy, stale=stale, last_updated_ts=time.time())


# ---------------- uncertainty ----------------
def test_heuristic_uncertainty_bounded_and_temperature_monotonic():
    est = HeuristicUncertaintyEstimator()
    low = est.estimate("Explain caching.", 0.1)
    high = est.estimate("Explain caching.", 1.0)
    assert 0.0 <= low < high <= 1.0
    assert est.estimate("x " * 10_000, 5.0) <= 1.0


def test_rare_tokens_raise_uncertainty():
    est = HeuristicUncertaintyEstimator()
    plain = est.estimate("explain the cache design for this system", 0.5)
    rare = est.estimate("explain /var/log/node_7 run_2025 4096 tokens", 0.5)
    assert rare > plain


def test_logistic_estimator_selected_from_config():
    est = build_uncertainty_estimator({"uncertainty_estimator": {"type": "logistic", "params": {}}})
    assert isinstance(est, LogisticUncertaintyEstimator)
    assert 0.0 < est.estimate("hello", 0.5) < 1.0


# ---------------- KV-aware scoring ----------------
def test_kv_aware_contributions_sum_to_score():
    w = RoutingWeights()
    b = score_kv_aware(node("http://a", 2048, 4), 0.4, w, 16, "prompt", "s1")
    assert b.score == pytest.approx(sum(b.contributions.values()))
    assert b.contributions["free_kv"] == pytest.approx(0.75)
    assert b.contributions["load"] == pytest.approx(-0.25 * 0.25)
    assert b.contributions["uncertainty_x_pressure"] == pytest.approx(-0.4 * 0.25)


def test_kv_aware_prefers_free_capacity_without_affinity():
    w = RoutingWeights(affinity=0.0)
    busy = score_kv_aware(node("http://busy", 7000, 2), 0.3, w, 16, "p", None)
    free = score_kv_aware(node("http://free", 1000, 2), 0.3, w, 16, "p", None)
    assert free.score > busy.score


def test_uncertainty_penalises_cache_pressure_more():
    w = RoutingWeights(affinity=0.0)
    n = node("http://a", 6000, 2)
    assert score_kv_aware(n, 0.9, w, 16, "p", None).score < score_kv_aware(n, 0.1, w, 16, "p", None).score


def test_stale_penalty_applied():
    w = RoutingWeights(affinity=0.0)
    fresh = score_kv_aware(node("http://a", 4000, 2), 0.3, w, 16, "p", None)
    stale = score_kv_aware(node("http://a", 4000, 2, stale=True), 0.3, w, 16, "p", None)
    assert fresh.score - stale.score == pytest.approx(w.delta)


def test_node_without_metrics_scores_minimum():
    b = score_kv_aware(NodeState(url="http://x"), 0.3, RoutingWeights(), 16, "p", None)
    assert b.score == -9999.0


def test_prefix_affinity_deterministic():
    a = compute_prefix_affinity("prompt", "session-1", "http://n1")
    assert a == compute_prefix_affinity("prompt", "session-1", "http://n1")
    assert a in (0.0, 1.0)


# ---------------- other strategies ----------------
def test_least_loaded_scores_by_load():
    lo = score_least_loaded(node("http://a", 7000, 1), 16, 0.3)
    hi = score_least_loaded(node("http://b", 100, 10), 16, 0.3)
    assert lo.score > hi.score


def test_round_robin_peek_does_not_advance():
    p = peek_round_robin_index(3)
    assert peek_round_robin_index(3) == p
    assert next_round_robin_index(3) == p
    assert peek_round_robin_index(3) == (p + 1) % 3


# ---------------- vLLM metrics parsing ----------------
VLLM_V1 = """
# HELP vllm:kv_cache_usage_perc KV-cache usage. 1 means 100 percent usage.
vllm:kv_cache_usage_perc{engine="0",model_name="m"} 0.42
vllm:num_requests_running{engine="0",model_name="m"} 3.0
vllm:num_requests_waiting{engine="0",model_name="m"} 1.0
vllm:prefix_cache_queries_total{engine="0",model_name="m"} 200.0
vllm:prefix_cache_hits_total{engine="0",model_name="m"} 50.0
"""


def test_vllm_v1_metrics():
    m = vllm_metrics_from_prometheus(VLLM_V1)
    assert (m.kv_used_mb, m.kv_capacity_mb, m.kv_unit) == (42, 100, "percent")
    assert m.active_requests == 3 and m.waiting_requests == 1
    assert m.prefix_cache_hit_rate == pytest.approx(0.25)


def test_vllm_v0_metric_name_and_no_prefix_counters():
    m = vllm_metrics_from_prometheus('vllm:gpu_cache_usage_perc{model_name="m"} 0.1\nvllm:num_requests_running 0\n')
    assert m.kv_used_mb == 10 and m.prefix_cache_hit_rate is None and m.waiting_requests is None


def test_vllm_missing_kv_metric_is_an_error():
    with pytest.raises(BackendError):
        vllm_metrics_from_prometheus("process_cpu_seconds_total 1.0\n")
    assert parse_prometheus("# comment\nfoo 1\nbar{a=\"b\"} 2.5\n") == {"foo": [1.0], "bar": [2.5]}


# ---------------- registry / metrics ----------------
def test_registry_degrade_marks_unhealthy_and_emits_event():
    events = []
    reg = NodeRegistry(["http://a"], 1, 30, 15, 1.0, on_event=lambda t, d: events.append((t, d)))
    reg._state["http://a"] = node("http://a", 100, 1)
    assert reg.get_states()[0].healthy
    reg.mark_degraded("http://a")
    assert not reg.get_states()[0].healthy
    assert reg.status_of("http://a") == "degraded"
    assert [d["to"] for t, d in events if t == "node.health_changed"] == ["healthy", "degraded"]


def test_registry_stale_metrics_are_unhealthy():
    reg = NodeRegistry(["http://a"], 1, 5, 15, 1.0)
    st = node("http://a", 100, 1)
    st.last_updated_ts = time.time() - 60
    reg._state["http://a"] = st
    s = reg.get_states()[0]
    assert s.stale and not s.healthy and reg.status_of("http://a") == "stale"


def test_metrics_percentiles_and_timeseries():
    assert percentile([], 50) is None
    assert percentile([1, 2, 3, 4], 50) == pytest.approx(2.5)
    m = RouterMetrics()
    m.record_request(0.2, 10, 8)
    m.record_failed_request()
    ts = m.timeseries()
    assert ts[-1]["requests"] == 2 and ts[-1]["failed"] == 1
    assert m.snapshot().requests_total == 1


async def test_vllm_backend_generate_uses_v1_completions():
    import httpx
    from kv_router.backends import VLLMBackend
    from kv_router.config import NodeSpec
    from kv_router.models import GenerateRequest

    seen = []

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((req.method, req.url.path))
        if req.url.path == "/v1/models":
            return httpx.Response(200, json={"data": [{"id": "qwen-test"}]})
        if req.url.path == "/v1/completions":
            import json as _json
            body = _json.loads(req.content)
            assert body["model"] == "qwen-test" and body["prompt"] == "hello" and body["max_tokens"] == 7
            return httpx.Response(200, json={"model": "qwen-test", "choices": [{"text": " world", "finish_reason": "length"}], "usage": {"completion_tokens": 7}})
        return httpx.Response(404)

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        out = await VLLMBackend().generate(client, NodeSpec(url="http://w1", name="w1", backend="vllm", model=None), GenerateRequest(prompt="hello", max_tokens=7), 5.0)
    assert seen == [("GET", "/v1/models"), ("POST", "/v1/completions")]
    assert out["text"] == " world" and out["model"] == "qwen-test"
    assert not out.get("mock")
