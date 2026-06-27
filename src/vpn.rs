use crate::config::Config;
use anyhow::Result;
use chrono::{DateTime, Utc};
use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

// Nhịp tối thiểu giữa 2 lần reconnect
const RECONNECT_MIN_INTERVAL: u64 = 60; // giây

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VpnStatus {
    pub connected: bool,
    pub local_ip: Option<String>,
    pub public_ip: Option<String>,
    pub active_config: String,
    pub interface: String,
    pub updated_at: DateTime<Utc>,
}

pub struct VpnManager {
    config: Config,
    status: Arc<RwLock<VpnStatus>>,
    should_be_connected: Arc<RwLock<bool>>,
    // Shared với ProxyState — fail-closed: false => proxy trả 503
    vpn_connected: Arc<AtomicBool>,
}

impl VpnManager {
    pub fn new(config: Config) -> Self {
        // OpenVPN được entrypoint.sh start trước Rust app — nhận ownership nếu tun0 đã up
        let initial_connected = Command::new("ip")
            .args(&["link", "show", "dev", "tun0"])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);

        let status = VpnStatus {
            connected: initial_connected,
            local_ip: None,
            public_ip: None,
            active_config: config.openvpn_config.clone(),
            interface: "tun0".to_string(),
            updated_at: Utc::now(),
        };

        VpnManager {
            config,
            status: Arc::new(RwLock::new(status)),
            should_be_connected: Arc::new(RwLock::new(initial_connected)),
            vpn_connected: Arc::new(AtomicBool::new(initial_connected)),
        }
    }

    /// Arc dùng chung với ProxyState để fail-closed.
    pub fn vpn_connected_handle(&self) -> Arc<AtomicBool> {
        self.vpn_connected.clone()
    }

    pub async fn refresh_status(&self) -> Result<bool> {
        let output = Command::new("ip")
            .args(&["addr", "show", "dev", "tun0"])
            .output();

        let mut status = self.status.write();
        status.updated_at = Utc::now();

        match output {
            Ok(out) => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                status.connected = out.status.success() && !stdout.contains("NOT_FOUND");

                if status.connected {
                    if let Some(line) = stdout.lines().find(|l| l.contains("inet ")) {
                        if let Some(ip_with_cidr) = line.split_whitespace().nth(1) {
                            let ip = ip_with_cidr.split('/').next().unwrap_or(ip_with_cidr);
                            status.local_ip = Some(ip.to_string());
                        }
                    }
                } else {
                    status.local_ip = None;
                }

                Ok(status.connected)
            }
            Err(_) => {
                status.connected = false;
                status.local_ip = None;
                Ok(false)
            }
        }
    }

    pub async fn start_openvpn(&self, config_path: &str) -> Result<bool> {
        // Fix 5: đảm bảo chỉ 1 daemon — kill daemon cũ trước khi start
        Command::new("pkill")
            .args(&["-TERM", "openvpn"])
            .output()
            .ok();
        for _ in 0..3 {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let still = Command::new("pgrep")
                .args(&["-x", "openvpn"])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);
            if !still {
                break;
            }
        }
        // Xoá tun zombie do persist-tun (nếu còn) để daemon mới tạo tun0 sạch
        Command::new("ip")
            .args(&["link", "delete", "tun0"])
            .output()
            .ok();

        self.clear_dns_rules().await.ok();
        self.setup_initial_dns().await.ok();

        let creds_file = "/etc/openvpn/creds/auth.txt";
        let patched_config = "/etc/openvpn/client/config-run.ovpn";

        std::fs::write(
            creds_file,
            format!(
                "{}\n{}\n",
                self.config.openvpn_username, self.config.openvpn_password
            ),
        )?;

        // Fix 6: chèn creds + ép dev tun0 + bỏ persist-tun (chống tun1 & zombie)
        let sed_cmd = format!(
            "sed -e 's|auth-user-pass|auth-user-pass {}|g' -e 's|^dev tun$|dev tun0|g' -e '/^persist-tun$/d' '{}' > '{}'",
            creds_file, config_path, patched_config
        );

        Command::new("sh").arg("-c").arg(&sed_cmd).output()?;

        Command::new("openvpn")
            .args(&[
                "--config",
                patched_config,
                "--dev",
                "tun0",
                "--explicit-exit-notify",
                "2",
                "--daemon",
                "--log",
                "/tmp/openvpn.log",
            ])
            .output()?;

        for _ in 0..20 {
            tokio::time::sleep(Duration::from_secs(1)).await;
            self.refresh_status().await.ok();
            if self.status.read().connected {
                *self.should_be_connected.write() = true;
                self.apply_vpn_dns().await.ok();
                self.vpn_connected.store(true, Ordering::Relaxed);
                return Ok(true);
            }
        }

        Ok(false)
    }

    pub async fn stop_openvpn(&self) -> Result<()> {
        *self.should_be_connected.write() = false;
        self.vpn_connected.store(false, Ordering::Relaxed);
        Command::new("pkill")
            .args(&["-TERM", "openvpn"])
            .output()
            .ok();

        for _ in 0..10 {
            tokio::time::sleep(Duration::from_secs(1)).await;
            self.refresh_status().await.ok();
            if !self.status.read().connected {
                break;
            }
        }

        let mut status = self.status.write();
        status.public_ip = None;

        Ok(())
    }

    pub async fn setup_initial_dns(&self) -> Result<()> {
        let resolv_conf = "nameserver 1.1.1.1\nnameserver 8.8.8.8\n";
        std::fs::write("/etc/resolv.conf", resolv_conf)?;
        Ok(())
    }

    /// Lấy UDP port của remote trong config (mặc định 1194) để cho phép OpenVPN
    /// connect/reconnect qua eth0 dù IP server đổi.
    fn remote_port(&self) -> String {
        let content = std::fs::read_to_string(&self.config.openvpn_config).unwrap_or_default();
        for line in content.lines() {
            let line = line.trim();
            if let Some(rest) = line.strip_prefix("remote ") {
                if let Some(port) = rest.split_whitespace().nth(1) {
                    if port.chars().all(|c| c.is_ascii_digit()) {
                        return port.to_string();
                    }
                }
            }
        }
        "1194".to_string()
    }

    pub async fn clear_dns_rules(&self) -> Result<()> {
        // Xoá hết rule DNS-reject cũ
        for _ in 0..10 {
            let out = Command::new("iptables")
                .args(&[
                    "-D", "OUTPUT", "-p", "udp", "--dport", "53", "-o", "eth0", "-j", "REJECT",
                ])
                .output();
            if out.map(|o| !o.status.success()).unwrap_or(true) {
                break;
            }
        }
        for _ in 0..10 {
            let out = Command::new("iptables")
                .args(&[
                    "-D", "OUTPUT", "-p", "tcp", "--dport", "53", "-o", "eth0", "-j", "REJECT",
                ])
                .output();
            if out.map(|o| !o.status.success()).unwrap_or(true) {
                break;
            }
        }

        // Xoá hết rule kill-switch cũ (để apply lại idempotent)
        let port = self.remote_port();
        for _ in 0..10 {
            let out = Command::new("iptables")
                .args(&["-D", "OUTPUT", "-o", "eth0", "-j", "REJECT"])
                .output();
            if out.map(|o| !o.status.success()).unwrap_or(true) {
                break;
            }
        }
        for _ in 0..10 {
            let out = Command::new("iptables")
                .args(&[
                    "-D",
                    "OUTPUT",
                    "-o",
                    "eth0",
                    "-m",
                    "state",
                    "--state",
                    "ESTABLISHED,RELATED",
                    "-j",
                    "ACCEPT",
                ])
                .output();
            if out.map(|o| !o.status.success()).unwrap_or(true) {
                break;
            }
        }
        for _ in 0..10 {
            let out = Command::new("iptables")
                .args(&[
                    "-D", "OUTPUT", "-o", "eth0", "-p", "udp", "--dport", &port, "-j", "ACCEPT",
                ])
                .output();
            if out.map(|o| !o.status.success()).unwrap_or(true) {
                break;
            }
        }

        Ok(())
    }

    pub async fn apply_vpn_dns(&self) -> Result<()> {
        let resolv_conf = "nameserver 1.1.1.1\nnameserver 8.8.8.8\n";
        std::fs::write("/etc/resolv.conf", resolv_conf)?;

        // Chặn DNS rò qua eth0 (chỉ cho qua tun0)
        Command::new("iptables")
            .args(&[
                "-A", "OUTPUT", "-p", "udp", "--dport", "53", "-o", "eth0", "-j", "REJECT",
            ])
            .output()
            .ok();
        Command::new("iptables")
            .args(&[
                "-A", "OUTPUT", "-p", "tcp", "--dport", "53", "-o", "eth0", "-j", "REJECT",
            ])
            .output()
            .ok();

        // ── Kill switch ───────────────────────────────────────────────────────
        // Cho OpenVPN connect/reconnect ra ngoài qua eth0 (UDP remote port) +
        // giữ kết nối đã thiết lập; chặn mọi NEW connection khác trên eth0.
        // => Proxy traffic chỉ có thể đi qua tun0; VPN drop => không leak.
        let port = self.remote_port();
        Command::new("iptables")
            .args(&[
                "-A", "OUTPUT", "-o", "eth0", "-p", "udp", "--dport", &port, "-j", "ACCEPT",
            ])
            .output()
            .ok();
        Command::new("iptables")
            .args(&[
                "-A",
                "OUTPUT",
                "-o",
                "eth0",
                "-m",
                "state",
                "--state",
                "ESTABLISHED,RELATED",
                "-j",
                "ACCEPT",
            ])
            .output()
            .ok();
        Command::new("iptables")
            .args(&["-A", "OUTPUT", "-o", "eth0", "-j", "REJECT"])
            .output()
            .ok();

        Ok(())
    }

    pub fn get_status(&self) -> VpnStatus {
        let mut status = self.status.read().clone();

        let output = Command::new("ip")
            .args(&["addr", "show", "dev", "tun0"])
            .output();

        match output {
            Ok(out) => {
                let stdout = String::from_utf8_lossy(&out.stdout);
                status.connected = !stdout.contains("NOT_FOUND") && out.status.success();

                if status.connected {
                    if let Some(line) = stdout.lines().find(|l| l.contains("inet ")) {
                        if let Some(ip_with_cidr) = line.split_whitespace().nth(1) {
                            let ip = ip_with_cidr.split('/').next().unwrap_or(ip_with_cidr);
                            status.local_ip = Some(ip.to_string());
                        }
                    }
                } else {
                    status.local_ip = None;
                }
            }
            Err(_) => {
                status.connected = false;
                status.local_ip = None;
            }
        }

        status
    }

    pub async fn health_monitor(&self) {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        let mut ip_fetch_counter = 0;
        let mut last_reconnect: Option<Instant> = None;

        loop {
            interval.tick().await;

            // ── 1) Daemon còn sống? ──────────────────────────────────────────
            let should_be = *self.should_be_connected.read();
            if should_be {
                let is_alive = Command::new("pgrep")
                    .args(&["-x", "openvpn"])
                    .output()
                    .map(|o| o.status.success())
                    .unwrap_or(false);

                if !is_alive {
                    tracing::warn!("OpenVPN process died");
                    self.vpn_connected.store(false, Ordering::Relaxed);
                    // Fix 4: KHÔNG set should_be_connected=false => retry vô hạn (có nhịp)
                    if can_act(&mut last_reconnect, RECONNECT_MIN_INTERVAL) {
                        if let Ok(active_config) = std::env::var("OPENVPN_CONFIG") {
                            let _ = self.start_openvpn(&active_config).await;
                        }
                    }
                }
            }

            // ── 2) tun0 thực sự up? ──────────────────────────────────────────
            let tun0_up = Command::new("ip")
                .args(&["link", "show", "dev", "tun0"])
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false);

            if !tun0_up {
                self.vpn_connected.store(false, Ordering::Relaxed);
                self.status.write().public_ip = None;
                ip_fetch_counter = 0;
                continue;
            }

            // ── 3) Public IP refresh mỗi ~2 phút ────────────────────────────
            ip_fetch_counter += 1;
            if ip_fetch_counter >= 4 {
                ip_fetch_counter = 0;
                if let Some(ip) = self.fetch_public_ip().await {
                    self.status.write().public_ip = Some(ip);
                }
            }

            // Healthy khi tun0 up. Không khóa IP/country theo file OVPN.
            self.vpn_connected.store(tun0_up, Ordering::Relaxed);
        }
    }

    /// Lấy (public_ip, countryCode) qua tun0 bằng ip-api.
    pub async fn fetch_ip_and_country(&self) -> Option<(String, String)> {
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(8))
            .build()
            .ok()?;

        let resp = client
            .get("http://ip-api.com/line/?fields=query,countryCode")
            .send()
            .await
            .ok()?;
        let text = resp.text().await.ok()?;
        let mut lines = text.lines();
        let ip = lines.next()?.trim().to_string();
        let cc = lines.next()?.trim().to_string();
        if ip.is_empty() || cc.is_empty() || ip.len() >= 40 {
            return None;
        }
        Some((ip, cc))
    }

    pub async fn fetch_public_ip(&self) -> Option<String> {
        self.fetch_ip_and_country().await.map(|(ip, _)| ip)
    }
}

/// Nhịp tối thiểu giữa 2 hành động: trả true (và cập nhật mốc) nếu đã đủ `secs`.
fn can_act(last: &mut Option<Instant>, secs: u64) -> bool {
    match last {
        Some(t) if t.elapsed().as_secs() < secs => false,
        _ => {
            *last = Some(Instant::now());
            true
        }
    }
}
