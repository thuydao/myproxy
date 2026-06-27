use axum::{extract::State, http::StatusCode, Json};
use serde_json::json;
use std::sync::Arc;

use crate::proxy::ProxyState;
use crate::vpn::VpnManager;

pub async fn handler(
    State((_, _proxy)): State<(Arc<VpnManager>, Arc<ProxyState>)>,
) -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::OK,
        Json(json!({
            "port": 8888,
            "endpoints": [
                { "method": "GET", "path": "/health", "description": "Liveness check (fast)" },
                { "method": "GET", "path": "/api/status", "description": "VPN status + public IP lookup" },
                { "method": "GET", "path": "/api/locations", "description": "List available OpenVPN configs" },
                { "method": "POST", "path": "/api/connect", "description": "Connect / reconnect. Body: { config: \"config1\"|\"config2\" }" },
                { "method": "POST", "path": "/api/disconnect", "description": "Disconnect from VPN" },
                { "method": "GET", "path": "/api/docs", "description": "This documentation" },
            ],
        })),
    )
}
