use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::env;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Config {
    pub port: u16,
    pub proxy_port: u16,
    pub openvpn_username: String,
    pub openvpn_password: String,
    pub openvpn_config: String,
}

impl Config {
    pub fn from_env() -> Result<Self> {
        dotenv::dotenv().ok();

        Ok(Config {
            port: env::var("PORT")
                .unwrap_or_else(|_| "3000".to_string())
                .parse()?,
            proxy_port: env::var("PROXY_PORT")
                .unwrap_or_else(|_| "8888".to_string())
                .parse()?,
            openvpn_username: env::var("OPENVPN_USERNAME")?,
            openvpn_password: env::var("OPENVPN_PASSWORD")?,
            openvpn_config: env::var("OPENVPN_CONFIG")
                .unwrap_or_else(|_| "/etc/openvpn/client/config.ovpn".to_string()),
        })
    }
}
