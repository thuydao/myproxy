use axum::{extract::State, http::StatusCode, Json};
use serde_json::json;
use std::sync::Arc;

use crate::proxy::ProxyState;
use crate::vpn::VpnManager;

pub async fn handler(
    State((vpn, proxy)): State<(Arc<VpnManager>, Arc<ProxyState>)>,
) -> (StatusCode, Json<serde_json::Value>) {
    let _ = vpn.refresh_status().await;
    let mut status = vpn.get_status();

    if status.connected {
        if let Some(ip) = vpn.fetch_public_ip().await {
            status.public_ip = Some(ip);
        }
    }

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "data": {
                "connected": status.connected,
                "local_ip": status.local_ip,
                "public_ip": status.public_ip,
                "active_config": status.active_config,
                "interface": status.interface,
                "active_connections": proxy.active_count(),
                "updated_at": status.updated_at.to_rfc3339(),
            }
        })),
    )
}
