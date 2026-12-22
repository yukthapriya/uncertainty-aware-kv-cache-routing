use actix_web::{get, post, web, App, HttpResponse, HttpServer, Responder};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

#[derive(Debug, Deserialize)]
struct ScoreRequest {
    uncertainty: f64,
    max_active_requests: i32,
    weights: RoutingWeights,
    nodes: Vec<NodeInput>,
}

#[derive(Debug, Deserialize)]
struct RoutingWeights {
    alpha: f64,
    beta: f64,
    gamma: f64,
    delta: f64,
    /// Weight of the session/prefix affinity term. Optional for backward
    /// compatibility: callers that omit it get the original 4-term formula.
    #[serde(default)]
    affinity: f64,
}

#[derive(Debug, Deserialize)]
struct NodeInput {
    node_url: String,
    kv_used_mb: i32,
    kv_capacity_mb: i32,
    active_requests: i32,
    healthy: bool,
    stale: bool,
    /// Affinity signal computed by the caller (0.0 or 1.0 in the Python router).
    #[serde(default)]
    prefix_affinity: f64,
}

#[derive(Debug, Serialize)]
struct ScoreResponse {
    ranked_nodes: Vec<NodeScore>,
}

#[derive(Debug, Serialize)]
struct NodeScore {
    node_url: String,
    free_kv_ratio: f64,
    cache_pressure: f64,
    load_ratio: f64,
    uncertainty: f64,
    stale_penalty: f64,
    score: f64,
    healthy: bool,
    stale: bool,
    prefix_affinity: f64,
    contributions: BTreeMap<String, f64>,
}

#[derive(Debug, Serialize)]
struct ErrorBody {
    error: String,
}

struct AppState {
    started: Instant,
    requests: AtomicU64,
}

// Not f64::clamp: that returns NaN for NaN input, while max/min maps NaN to
// 0.0, which keeps a malformed metric from poisoning the score.
#[allow(clippy::manual_clamp)]
fn clamp01(value: f64) -> f64 {
    value.max(0.0).min(1.0)
}

fn validate(req: &ScoreRequest) -> Result<(), String> {
    if !req.uncertainty.is_finite() || !(0.0..=1.0).contains(&req.uncertainty) {
        return Err("uncertainty must be a finite number in [0, 1]".into());
    }
    let w = &req.weights;
    for (name, v) in [("alpha", w.alpha), ("beta", w.beta), ("gamma", w.gamma), ("delta", w.delta), ("affinity", w.affinity)] {
        if !v.is_finite() {
            return Err(format!("weight {name} must be finite"));
        }
    }
    if req.nodes.len() > 1024 {
        return Err("too many nodes (max 1024)".into());
    }
    for n in &req.nodes {
        if n.node_url.is_empty() {
            return Err("node_url must not be empty".into());
        }
        if !n.prefix_affinity.is_finite() {
            return Err(format!("prefix_affinity for {} must be finite", n.node_url));
        }
    }
    Ok(())
}

fn score_nodes(req: &ScoreRequest) -> Vec<NodeScore> {
    let mut ranked_nodes: Vec<NodeScore> = req
        .nodes
        .iter()
        .map(|node| {
            let capacity = if node.kv_capacity_mb <= 0 { 1 } else { node.kv_capacity_mb };
            let used = node.kv_used_mb.max(0).min(capacity);

            let free_kv_ratio = (capacity - used) as f64 / capacity as f64;
            let cache_pressure = used as f64 / capacity as f64;
            let load_ratio = if req.max_active_requests <= 0 {
                node.active_requests as f64
            } else {
                clamp01(node.active_requests as f64 / req.max_active_requests as f64)
            };
            let stale_penalty = if node.stale { 1.0 } else { 0.0 };

            let mut contributions = BTreeMap::new();
            contributions.insert("prefix_affinity".to_string(), req.weights.affinity * node.prefix_affinity);
            contributions.insert("free_kv".to_string(), req.weights.alpha * free_kv_ratio);
            contributions.insert("load".to_string(), -req.weights.beta * load_ratio);
            contributions.insert(
                "uncertainty_x_pressure".to_string(),
                -req.weights.gamma * req.uncertainty * cache_pressure,
            );
            contributions.insert("stale_penalty".to_string(), -req.weights.delta * stale_penalty);
            let total: f64 = contributions.values().sum();

            NodeScore {
                node_url: node.node_url.clone(),
                free_kv_ratio,
                cache_pressure,
                load_ratio,
                uncertainty: req.uncertainty,
                stale_penalty,
                score: total,
                healthy: node.healthy,
                stale: node.stale,
                prefix_affinity: node.prefix_affinity,
                contributions,
            }
        })
        .collect();

    // Stable sort, descending; total_cmp never panics (NaN cannot occur after validation).
    ranked_nodes.sort_by(|a, b| b.score.total_cmp(&a.score));
    ranked_nodes
}

#[post("/score")]
async fn score(state: web::Data<AppState>, req: web::Json<ScoreRequest>) -> impl Responder {
    state.requests.fetch_add(1, Ordering::Relaxed);
    if let Err(error) = validate(&req) {
        return HttpResponse::BadRequest().json(ErrorBody { error });
    }
    HttpResponse::Ok().json(ScoreResponse { ranked_nodes: score_nodes(&req) })
}

#[get("/health")]
async fn health(state: web::Data<AppState>) -> impl Responder {
    HttpResponse::Ok().json(serde_json::json!({
        "status": "ok",
        "service": "rust_scorer",
        "version": env!("CARGO_PKG_VERSION"),
        "uptime_seconds": state.started.elapsed().as_secs_f64(),
        "score_requests_total": state.requests.load(Ordering::Relaxed),
    }))
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    let port: u16 = std::env::var("RUST_SCORER_PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(9000);
    // Loopback by default: the scorer has no authentication and is only meant
    // to be reached by the router. Docker sets RUST_SCORER_HOST=0.0.0.0 on an
    // internal network without publishing the port.
    let host = std::env::var("RUST_SCORER_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());
    println!("Rust scorer listening on {host}:{port}");

    let state = web::Data::new(AppState { started: Instant::now(), requests: AtomicU64::new(0) });
    HttpServer::new(move || {
        App::new()
            .app_data(state.clone())
            .app_data(web::JsonConfig::default().limit(1 << 20).error_handler(|err, _req| {
                let body = ErrorBody { error: err.to_string() };
                actix_web::error::InternalError::from_response(err, HttpResponse::BadRequest().json(body)).into()
            }))
            .service(score)
            .service(health)
    })
    .shutdown_timeout(2)
    .client_request_timeout(std::time::Duration::from_secs(5))
    .bind((host.as_str(), port))?
    .run()
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(url: &str, used: i32, active: i32, stale: bool, affinity: f64) -> NodeInput {
        NodeInput {
            node_url: url.into(),
            kv_used_mb: used,
            kv_capacity_mb: 8192,
            active_requests: active,
            healthy: true,
            stale,
            prefix_affinity: affinity,
        }
    }

    fn weights(affinity: f64) -> RoutingWeights {
        RoutingWeights { alpha: 1.0, beta: 0.25, gamma: 1.0, delta: 2.0, affinity }
    }

    #[test]
    fn ranks_free_capacity_first() {
        let req = ScoreRequest {
            uncertainty: 0.3,
            max_active_requests: 16,
            weights: weights(0.5),
            nodes: vec![node("a", 6000, 2, false, 0.0), node("b", 1000, 2, false, 0.0)],
        };
        let ranked = score_nodes(&req);
        assert_eq!(ranked[0].node_url, "b");
    }

    #[test]
    fn matches_python_formula() {
        let req = ScoreRequest {
            uncertainty: 0.4,
            max_active_requests: 16,
            weights: weights(0.5),
            nodes: vec![node("a", 2048, 4, false, 1.0)],
        };
        let s = &score_nodes(&req)[0];
        let expected = 0.5 * 1.0 + 1.0 * 0.75 - 0.25 * 0.25 - 1.0 * 0.4 * 0.25 - 0.0;
        assert!((s.score - expected).abs() < 1e-12);
        let sum: f64 = s.contributions.values().sum();
        assert!((sum - s.score).abs() < 1e-12);
    }

    #[test]
    fn stale_nodes_are_penalised() {
        let req = ScoreRequest {
            uncertainty: 0.0,
            max_active_requests: 16,
            weights: weights(0.0),
            nodes: vec![node("stale", 0, 0, true, 0.0), node("fresh", 4096, 8, false, 0.0)],
        };
        assert_eq!(score_nodes(&req)[0].node_url, "fresh");
    }

    #[test]
    fn rejects_out_of_range_uncertainty() {
        let req = ScoreRequest { uncertainty: 1.5, max_active_requests: 16, weights: weights(0.0), nodes: vec![] };
        assert!(validate(&req).is_err());
    }
}
