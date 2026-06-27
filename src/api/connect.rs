use axum::{extract::State, http::StatusCode, Json};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::sync::Arc;

use crate::proxy::ProxyState;
use crate::vpn::VpnManager;

#[derive(Debug, Deserialize)]
pub struct ConnectRequest {
    pub config: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ConnectResponse {
    pub success: bool,
    pub message: String,
}

pub async fn handler(
    State((vpn, _proxy)): State<(Arc<VpnManager>, Arc<ProxyState>)>,
    Json(req): Json<ConnectRequest>,
) -> (StatusCode, Json<serde_json::Value>) {
    let _ = vpn.refresh_status().await;

    let config_path = match &req.config {
        Some(config) => {
            let path = match config.as_str() {
                "config1" => "/etc/openvpn/client/config.ovpn",
                "config2" => "/etc/openvpn/client/config2.ovpn",
                _ => {
                    return (
                        StatusCode::BAD_REQUEST,
                        Json(json!({
                            "success": false,
                            "message": format!("Unknown config: {}", config),
                        })),
                    )
                }
            };
            path.to_string()
        }
        None => vpn.get_status().active_config.clone(),
    };

    if vpn.get_status().connected {
        match vpn.stop_openvpn().await {
            Ok(_) => tracing::info!("Disconnected from VPN"),
            Err(e) => tracing::error!("Error disconnecting: {}", e),
        }
    }

    match vpn.start_openvpn(&config_path).await {
        Ok(true) => {
            let _ = vpn.refresh_status().await;
            (
                StatusCode::OK,
                Json(json!({
                    "success": true,
                    "message": format!("Connected using {}", std::path::Path::new(&config_path).file_name().unwrap_or_default().to_string_lossy()),
                    "data": vpn.get_status(),
                })),
            )
        }
        Ok(false) => {
            let _ = vpn.refresh_status().await;
            (
                StatusCode::OK,
                Json(json!({
                    "success": false,
                    "message": "Connection timed out",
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
