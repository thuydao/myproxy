mod api;
mod config;
mod proxy;
mod vpn;

use anyhow::Result;
use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{Request, StatusCode},
    middleware::Next,
    response::Response,
    routing::{get, post},
    Router,
};
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;
use tower::ServiceBuilder;
use tower_http::trace::TraceLayer;
use tracing_subscriber;

use config::Config;
use proxy::ProxyState;
use vpn::VpnManager;

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt::init();

    let config = Config::from_env()?;
    let vpn_manager = Arc::new(VpnManager::new(config.clone()));
    let proxy_state = Arc::new(ProxyState::new(
        config.clone(),
        vpn_manager.vpn_connected_handle(),
    ));

    let vpn_manager_clone = vpn_manager.clone();
    tokio::spawn(async move {
        vpn_manager_clone.health_monitor().await;
    });

    let app = Router::new()
        .route("/health", get(api::health::handler))
        .route("/api/status", get(api::status::handler))
        .route("/api/locations", get(api::locations::handler))
        .route("/api/connect", post(api::connect::handler))
        .route("/api/disconnect", post(api::disconnect::handler))
        .route("/api/docs", get(api::docs::handler))
        .layer(
            ServiceBuilder::new()
                .layer(TraceLayer::new_for_http())
                .layer(axum::middleware::from_fn(request_timeout)),
        )
        .with_state((vpn_manager.clone(), proxy_state.clone()))
        .fallback(fallback_404);

    let http_listener = TcpListener::bind(format!("0.0.0.0:{}", config.port)).await?;

    let http_addr = http_listener.local_addr()?;
    tracing::info!("HTTP API listening on {}", http_addr);

    let http_server = axum::serve(
        http_listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    );

    let proxy_listener = TcpListener::bind(format!("0.0.0.0:{}", config.proxy_port)).await?;

    let proxy_addr = proxy_listener.local_addr()?;
    tracing::info!("HTTP Proxy listening on {}", proxy_addr);

    let proxy_server = proxy::start_proxy_server(proxy_listener, proxy_state.clone());

    tokio::select! {
        result = http_server => {
            tracing::error!("HTTP server error: {:?}", result);
        }
        result = proxy_server => {
            tracing::error!("Proxy server error: {:?}", result);
        }
    }

    Ok(())
}

async fn request_timeout(req: Request<Body>, next: Next) -> Response {
    match tokio::time::timeout(std::time::Duration::from_secs(300), next.run(req)).await {
        Ok(res) => res,
        Err(_) => Response::builder()
            .status(StatusCode::REQUEST_TIMEOUT)
            .body(Body::from("Request timeout"))
            .unwrap(),
    }
}

async fn fallback_404() -> (StatusCode, String) {
    (StatusCode::NOT_FOUND, "Not Found".to_string())
}
