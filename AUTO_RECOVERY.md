# Auto-Recovery (Dashboard)

Dashboard tự động theo dõi và khôi phục lỗi **ngầm** (background).

## Tính năng

✅ **Tự động phát hiện lỗi** - Mỗi 15 giây kiểm tra tất cả proxy  
✅ **Thông minh khôi phục**:
   - Lần 1 fail → Thử reconnect VPN
   - Lần 2 fail → Restart container
   - Tối đa 3 lần retry  
✅ **Real-time UI updates** - SSE broadcast khi có lỗi/recovery  
✅ **Không cần service riêng** - Tích hợp vào dashboard

## Cách hoạt động

```
Mỗi 15 giây (pollAll):
│
├─ Check /health endpoint
├─ Nếu OFFLINE → Trigger recovery
│  └─ Attempt 1: docker restart
│  └─ Attempt 2: docker restart
│  └─ Attempt 3: docker restart
│  └─ Sau 5s cooldown, retry tiếp
│
├─ Nếu ONLINE nhưng VPN DISCONNECTED → Trigger recovery
│  └─ Attempt 1: POST /api/connect (reconnect VPN)
│  └─ Attempt 2: docker restart
│  └─ Attempt 3: docker restart
│
└─ SSE broadcast lên UI (real-time updates)
```

## Bật/tắt Auto-Recovery & Cấu hình

### Docker-compose
```yaml
dashboard:
  environment:
    AUTO_RECOVERY: "true"           # Bật auto-recovery
    HEALTH_POLL_INTERVAL: "30"      # Health check mỗi 30 giây (default)
    IP_POLL_INTERVAL: "120"         # Public IP check mỗi 120 giây (default)
```

**DDoS Protection** (mặc định):
- Health poll: **30 giây** (tránh quá nhiều requests)
- IP poll: **120 giây** (IP ít thay đổi, kiểm tra ít hơn)
- Recovery retry: **Exponential backoff** (5s → 10s → 20s)

### Tùy chỉnh nếu cần
```bash
# Health check nhanh hơn (10 giây) - chỉ dùng khi cần
docker compose up -d \
  -e HEALTH_POLL_INTERVAL=10 \
  -e IP_POLL_INTERVAL=90

# Hoặc tắt auto-recovery
docker compose up -d -e AUTO_RECOVERY=false
```

Rebuild:
```bash
docker compose up -d --build
```

## Xem logs

```bash
# Real-time dashboard logs
docker logs -f vpn-dashboard

# Xem recovery actions
docker logs vpn-dashboard | grep -i "recovery\|reconnect\|restart"
```

## Log examples

**✅ VPN reconnect successful:**
```
[recovery] us-01: Trying VPN reconnect...
[recovery] us-01: VPN reconnect successful
```

**🔄 Container restart:**
```
[recovery] us-02: Restarting container vpn-us-02...
[recovery] us-02: Container restart initiated
```

**📊 Poll cycle:**
```
[health] Polling 50 proxies...
[recovery] us-03: Attempting recovery (attempt 1/3)
[docker-events] vpn-us-03: start
```

## Thống kê

Dashboard track:
- `pollFailCount` - Liên tiếp failed checks per proxy
- `connectedState` - VPN connected status
- `recoveryAttempts` - Recovery attempt count & timing

## Khác với monitor.js cũ

| Tính năng | Monitor.js | Dashboard |
|-----------|-----------|-----------|
| **Location** | Service riêng | Tích hợp vào dashboard |
| **Docker socket** | Cần mount /docker.sock | Đã mount sẵn |
| **UI integration** | Không | SSE broadcast real-time |
| **Cấu hình** | ENV var riêng | Chỉ 1 biến `AUTO_RECOVERY` |
| **Complexity** | Cần management thêm | Giảm operational overhead |

## DDoS Protection Mechanism

Dashboard áp dụng các biện pháp để tránh chặn DDoS:

### 1️⃣ Configurable Poll Intervals
```
HEALTH_POLL_INTERVAL = 30s (default)  → 2 requests/min per proxy
IP_POLL_INTERVAL = 120s (default)     → 0.5 requests/min per proxy
```

Với 50 proxies:
- Health checks: 50 requests mỗi 30s = ~1.7 req/s (safe)
- IP checks: 50 requests mỗi 120s = ~0.4 req/s (very safe)

### 2️⃣ Exponential Backoff (Recovery)
```
Retry 1: 5 seconds   (5000ms)
Retry 2: 10 seconds  (5000 * 2)
Retry 3: 20 seconds  (5000 * 4)
```

Vd: Nếu 50 proxies fail đồng thời:
- Lần 1: 50 requests ngay
- Lần 2: 50 requests sau 10s (không quá tải)
- Lần 3: 50 requests sau 20s (network phục hồi)

### 3️⃣ Docker Events (Zero Overhead)
- Instant detection của container changes (start/stop/restart)
- **Không cần thêm requests**, dùng event stream

## Cấu hình nâng cao

Thay đổi via environment variables:

```yaml
# Dashboard chậm hơn, an toàn hơn (tránh rate limit)
HEALTH_POLL_INTERVAL: "60"      # 1 request mỗi phút
IP_POLL_INTERVAL: "300"         # 1 request mỗi 5 phút

# Hoặc nhanh hơn nếu proxy server có high-traffic tolerance
HEALTH_POLL_INTERVAL: "15"      # 4 requests/min
IP_POLL_INTERVAL: "60"          # 1 request/min
```

Hoặc sửa `dashboard/server.js` trực tiếp:

```javascript
const MAX_RECOVERY_ATTEMPTS = 3;
const HEALTH_POLL_INTERVAL = 30 * 1000;   // 30 seconds
const IP_POLL_INTERVAL = 120 * 1000;      // 120 seconds
```

## Troubleshooting

### Recovery không hoạt động

**Check 1:** Auto-recovery enabled?
```bash
docker logs vpn-dashboard | head -20 | grep -i recovery
```

**Check 2:** Dashboard có kết nối docker.sock?
```bash
docker logs vpn-dashboard | grep -i docker
```

**Check 3:** Proxy container tồn tại?
```bash
docker ps | grep vpn-
```

### Recovery loop quá nhanh

Tăng cooldown giữa recovery attempts (trong attemptRecovery):
```javascript
attempts.nextRetry = now + 10000; // Thay vì 5000 (10s cooldown)
```
