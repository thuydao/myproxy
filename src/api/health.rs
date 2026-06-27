use axum::{extract::State, http::StatusCode, Json};
use serde_json::json;
use std::sync::Arc;

use crate::proxy::ProxyState;
use crate::vpn::VpnManager;

pub async fn handler(
    State((vpn, proxy)): State<(Arc<VpnManager>, Arc<ProxyState>)>,
) -> (StatusCode, Json<serde_json::Value>) {
    let status = vpn.get_status();
    (
        StatusCode::OK,
        Json(json!({
            "status": "ok",
            "vpn": if status.connected { "connected" } else { "disconnected" },
            "localIp": status.local_ip,
            "activeConnections": proxy.active_count(),
            "publicIp": status.public_ip,
            "network": {},
        })),
    )
}
