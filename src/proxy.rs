use crate::config::Config;
use anyhow::Result;
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::{Request, Response, StatusCode};
use parking_lot::RwLock;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub struct ProxyState {
    config: Config,
    active_connections: Arc<AtomicUsize>,
    max_connections: usize,
    // Shared với VpnManager — fail-closed: false => từ chối forward
    vpn_connected: Arc<AtomicBool>,
}

impl ProxyState {
    pub fn new(config: Config, vpn_connected: Arc<AtomicBool>) -> Self {
        ProxyState {
            config,
            active_connections: Arc::new(AtomicUsize::new(0)),
            max_connections: 10000,
            vpn_connected,
        }
    }

    pub fn vpn_is_connected(&self) -> bool {
        self.vpn_connected.load(Ordering::Relaxed)
    }

    pub fn add_connection(&self) -> bool {
        let current = self.active_connections.load(Ordering::Relaxed);
        if current >= self.max_connections {
            return false;
        }
        self.active_connections.fetch_add(1, Ordering::Relaxed);
        true
    }

    pub fn remove_connection(&self) {
        self.active_connections.fetch_sub(1, Ordering::Relaxed);
    }

    pub fn active_count(&self) -> usize {
        self.active_connections.load(Ordering::Relaxed)
    }
}

pub async fn start_proxy_server(listener: TcpListener, state: Arc<ProxyState>) -> Result<()> {
    tracing::info!("Proxy server started");

    loop {
        match listener.accept().await {
            Ok((mut socket, addr)) => {
                let state = state.clone();
                tokio::spawn(async move {
                    if !state.add_connection() {
                        let _ = socket.shutdown().await;
                        return;
                    }

                    if let Err(e) = handle_proxy_request(socket, addr, state.clone()).await {
                        tracing::debug!("Proxy error: {}", e);
                    }

                    state.remove_connection();
                });
            }
            Err(e) => {
                tracing::error!("Accept error: {}", e);
            }
        }
    }
}

async fn handle_proxy_request(
    mut client: TcpStream,
    _addr: SocketAddr,
    state: Arc<ProxyState>,
) -> Result<()> {
    // Fail-closed: VPN chưa được xác nhận khỏe (down hoặc sai location) => từ chối.
    // Tuyệt đối không forward qua eth0/IP thật.
    if !state.vpn_is_connected() {
        let _ = client
            .write_all(
                b"HTTP/1.1 503 VPN Disconnected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            )
            .await;
        return Ok(());
    }

    let mut buffer = vec![0; 8192];
    let n = client.read(&mut buffer).await?;

    if n == 0 {
        return Ok(());
    }

    let request = String::from_utf8_lossy(&buffer[..n]);

    if request.starts_with("CONNECT ") {
        handle_https_tunnel(client, &request).await?;
        return Ok(());
    } else if let Some(line) = request.lines().next() {
        if let Some(url_start) = line.find(' ').map(|p| p + 1) {
            if let Some(url_end) = line[url_start..].find(' ') {
                let url = &line[url_start..url_start + url_end];
                if url.starts_with("http://") {
                    handle_http_proxy(&mut client, &request, url).await?;
                }
            }
        }
    }

    Ok(())
}

async fn handle_http_proxy(client: &mut TcpStream, request: &str, url: &str) -> Result<()> {
    let url_obj = url::Url::parse(url)?;
    let host = url_obj.host_str().unwrap_or("localhost");
    let port = url_obj.port().unwrap_or(80);

    let mut upstream = TcpStream::connect(format!("{}:{}", host, port)).await?;

    let headers_end = request.find("\r\n\r\n").unwrap_or(request.len());
    let headers = &request[..headers_end];
    let body_start = headers_end + 4;

    upstream.write_all(headers.as_bytes()).await?;
    upstream.write_all(b"\r\n\r\n").await?;

    if body_start < request.len() {
        upstream
            .write_all(&request[body_start..].as_bytes())
            .await?;
    }

    let mut buf = vec![0; 65536];
    loop {
        match upstream.read(&mut buf).await? {
            0 => break,
            n => {
                client.write_all(&buf[..n]).await?;
            }
        }
    }

    Ok(())
}

async fn handle_https_tunnel(mut client: TcpStream, request: &str) -> Result<()> {
    let line = request.lines().next().unwrap_or("");
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 2 {
        return Ok(());
    }

    let host_port = parts[1];
    let mut split = host_port.split(':');
    let host = split.next().unwrap_or("localhost");
    let port: u16 = split.next().unwrap_or("443").parse().unwrap_or(443);

    match TcpStream::connect(format!("{}:{}", host, port)).await {
        Ok(upstream) => {
            client
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await?;

            let (mut client_read, mut client_write) = client.into_split();
            let (mut upstream_read, mut upstream_write) = upstream.into_split();

            tokio::spawn(async move {
                let mut buf = vec![0; 65536];
                while let Ok(n) = client_read.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    if let Err(_) = upstream_write.write_all(&buf[..n]).await {
                        break;
                    }
                }
            });

            let mut buf = vec![0; 65536];
            loop {
                match upstream_read.read(&mut buf).await? {
                    0 => break,
                    n => {
                        client_write.write_all(&buf[..n]).await?;
                    }
                }
            }
        }
        Err(_) => {
            client
                .write_all(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                .await?;
        }
    }

    Ok(())
}
