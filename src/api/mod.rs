pub mod connect;
pub mod disconnect;
pub mod docs;
pub mod health;
pub mod locations;
pub mod status;

use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    pub data: Option<T>,
    pub message: Option<String>,
    pub error: Option<String>,
}

impl<T: Serialize> ApiResponse<T> {
    pub fn ok(data: T) -> Self {
        ApiResponse {
            success: true,
            data: Some(data),
            message: None,
            error: None,
        }
    }

    pub fn ok_with_message(data: T, message: String) -> Self {
        ApiResponse {
            success: true,
            data: Some(data),
            message: Some(message),
            error: None,
        }
    }
}
