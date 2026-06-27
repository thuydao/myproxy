use axum::{http::StatusCode, Json};
use serde_json::json;

pub async fn handler() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "data": [
                { "key": "config1", "name": "USA - Los Angeles 1", "file": "config.ovpn" },
                { "key": "config2", "name": "USA - Los Angeles 2", "file": "config2.ovpn" },
            ],
            "note": "Pass { \"config\": \"config1\" } or { \"config\": \"config2\" } to POST /api/connect",
        })),
    )
}
