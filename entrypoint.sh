#!/bin/bash
set -e

OPENVPN_CONFIG="${OPENVPN_CONFIG:-/etc/openvpn/client/config.ovpn}"
OPENVPN_USERNAME="${OPENVPN_USERNAME:-}"
OPENVPN_PASSWORD="${OPENVPN_PASSWORD:-}"
VPN_INTERFACE="${VPN_INTERFACE:-tun0}"

echo "========================================"
echo " VPN Proxy — startup"
echo "========================================"
echo " Config : $OPENVPN_CONFIG"
echo " Interface: $VPN_INTERFACE"
echo "========================================"

# ── Step 1: Write credentials file ───────────────────────────────────────────
echo "[1/3] Writing OpenVPN credentials..."
CREDS_FILE="/etc/openvpn/creds/auth.txt"
mkdir -p /etc/openvpn/creds
echo "$OPENVPN_USERNAME" >  "$CREDS_FILE"
echo "$OPENVPN_PASSWORD" >> "$CREDS_FILE"
chmod 600 "$CREDS_FILE"
echo "      done"

# ── Step 2: Patch config to reference the credentials file ───────────────────
# Đồng thời:
#   - ép `dev tun` -> `dev tun0` (daemon thứ 2 sẽ fail rõ ràng thay vì chiếm tun1)
#   - bỏ `persist-tun` (daemon chết thì tun0 biến mất => health check phát hiện đúng)
echo "[2/3] Patching OpenVPN config..."
PATCHED_CONFIG="/etc/openvpn/client/config-run.ovpn"
sed -e "s|auth-user-pass|auth-user-pass $CREDS_FILE|g" \
    -e "s|^dev tun$|dev tun0|g" \
    -e "/^persist-tun$/d" \
    "$OPENVPN_CONFIG" > "$PATCHED_CONFIG"
echo "      done"

# ── Step 3: Start OpenVPN in background, then wait for tun0 ──────────────────
# Use public DNS temporarily so OpenVPN can resolve the server hostname.
# /etc/resolv.conf may still contain VPN DNS (10.x.x.x) from a previous run,
# which is unreachable before the tunnel is up.
echo "nameserver 8.8.8.8"  > /etc/resolv.conf
echo "nameserver 1.1.1.1" >> /etc/resolv.conf

echo "[3/3] Starting OpenVPN..."
openvpn --config "$PATCHED_CONFIG" --dev tun0 --explicit-exit-notify 2 --daemon --log /tmp/openvpn.log

echo "      Waiting for $VPN_INTERFACE to come up (max 60s)..."
for i in $(seq 1 60); do
    if ip addr show dev "$VPN_INTERFACE" > /dev/null 2>&1; then
        VPN_IP=$(ip addr show dev "$VPN_INTERFACE" | grep -oP 'inet \K[\d.]+')
        echo "      VPN connected — local IP: $VPN_IP"
        break
    fi
    sleep 1
    if [ "$i" -eq 60 ]; then
        echo "      WARNING: $VPN_INTERFACE not up after 60s — check /tmp/openvpn.log"
    fi
done

# ── Fix DNS leak ──────────────────────────────────────────────────────────────
# Docker containers default to 127.0.0.11 (Docker embedded DNS) which runs on
# loopback — DNS queries never enter tun0, leaking to the host's ISP DNS.
# We replace /etc/resolv.conf with DNS servers that will be routed via tun0.
#
# Priority:
#   1. DNS pushed by the OpenVPN server (most correct — VPN provider's own DNS)
#   2. Fallback to 1.1.1.1 / 8.8.8.8 (still routed through tun0 after VPN connects)
echo "      Fixing DNS to prevent leaks..."
PUSHED_DNS=$(grep -oP '(?<=dhcp-option DNS )[\d.]+' /tmp/openvpn.log 2>/dev/null | head -2)

{
    if [ -n "$PUSHED_DNS" ]; then
        echo "# DNS pushed by VPN server"
        echo "$PUSHED_DNS" | while read -r ns; do echo "nameserver $ns"; done
    else
        echo "# Fallback DNS (routed through VPN)"
        echo "nameserver 1.1.1.1"
        echo "nameserver 8.8.8.8"
    fi
} > /etc/resolv.conf

echo "      /etc/resolv.conf:"
cat /etc/resolv.conf | sed 's/^/        /'

# Block DNS queries escaping via the Docker bridge (eth0) — only allow via tun0 or loopback
# This prevents any process from accidentally using Docker's 127.0.0.11 DNS.
iptables -A OUTPUT -p udp --dport 53 -o eth0 -j REJECT 2>/dev/null || true
iptables -A OUTPUT -p tcp --dport 53 -o eth0 -j REJECT 2>/dev/null || true
echo "      iptables: DNS on eth0 blocked"

# ── Kill switch ──────────────────────────────────────────────────────────────
# Chỉ cho OpenVPN connect/reconnect ra ngoài qua eth0 (UDP remote port) và giữ
# các kết nối đã thiết lập; chặn mọi NEW connection khác trên eth0.
# => Proxy traffic chỉ đi được qua tun0. VPN drop => proxy không thể leak ra IP thật.
REMOTE_PORT=$(grep '^remote ' "$OPENVPN_CONFIG" | head -1 | awk '{print $3}')
[ -z "$REMOTE_PORT" ] && REMOTE_PORT=1194
iptables -A OUTPUT -o eth0 -p udp --dport "$REMOTE_PORT" -j ACCEPT 2>/dev/null || true
iptables -A OUTPUT -o eth0 -m state --state ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || true
iptables -A OUTPUT -o eth0 -j REJECT 2>/dev/null || true
echo "      iptables: kill switch active (eth0 locked except VPN udp/$REMOTE_PORT)"

echo ""
echo "========================================"
echo " Starting Rust VPN Proxy server"
echo " API   → port 3000"
echo " Proxy → port 8888"
echo "========================================"
exec /app/vpn-proxy
