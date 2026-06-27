use axum::{extract::State, http::StatusCode, Json};
use serde_json::json;
use std::sync::Arc;

use crate::proxy::ProxyState;
use crate::vpn::VpnManager;

pub async fn handler(
    State((vpn, _proxy)): State<(Arc<VpnManager>, Arc<ProxyState>)>,
) -> (StatusCode, Json<serde_json::Value>) {
    let _ = vpn.refresh_status().await;

    if !vpn.get_status().connected {
        return (
            StatusCode::OK,
            Json(json!({
                "success": true,
                "message": "VPN is already disconnected",
                "data": vpn.get_status(),
            })),
        );
    }

    match vpn.stop_openvpn().await {
        Ok(_) => {
            let _ = vpn.refresh_status().await;
            (
                StatusCode::OK,
                Json(json!({
                    "success": true,
                    "message": "Disconnected",
                    "data": vpn.get_status(),
                })),
            )
        }
        Err(e) => {
            let _ = vpn.refresh_status().await;
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({
                    "success": false,
                    "error": e.to_string(),
                    "data": vpn.get_status(),
                })),
            )
        }
    }
}
