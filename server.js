require('dotenv').config();

const express = require('express');
const axios = require('axios');
const http = require('http');
const https = require('https');
const net = require('net');
const path = require('path');
const fs = require('fs');
const { exec } = require('child_process');
const { promisify } = require('util');

const execAsync = promisify(exec);

// ─── Connection Pooling (balanced for stability) ───────
const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 30,
  timeout: 120000,           // 2 min socket timeout (prevent hangs)
  freeSocketTimeout: 30000,  // Close idle sockets after 30s (prevent leak)
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 256,
  maxFreeSockets: 30,
  timeout: 120000,
  freeSocketTimeout: 30000,
});

const PROXY_PORT = parseInt(process.env.PROXY_PORT || '8888');

// ─── VPN Status & Control ──────────────────────────────────────────────────────

const CREDS_FILE     = '/etc/openvpn/creds/auth.txt';
const CONFIGS_DIR    = '/etc/openvpn/client';
const PATCHED_CONFIG = `${CONFIGS_DIR}/config-run.ovpn`;

const CONFIG_MAP = {
  'config1': 'config.ovpn',
  'config2': 'config2.ovpn',
};

const vpnStatus = {
  connected:    false,
  localIp:      null,
  publicIp:     null,
  activeConfig: process.env.OPENVPN_CONFIG || `${CONFIGS_DIR}/config.ovpn`,
  interface:    'tun0',
  updatedAt:    null,
};


let vpnLock = false;
let activeProxyConns = 0;
const once = fn => { let done = false; return () => { if (!done) { done = true; fn(); } }; };

async function refreshVpnStatus() {
  try {
    const { stdout } = await execAsync('ip addr show dev tun0 2>/dev/null || echo NOT_FOUND');
    vpnStatus.connected = !stdout.includes('NOT_FOUND');
    const match = stdout.match(/inet (\d+\.\d+\.\d+\.\d+)/);
    vpnStatus.localIp = vpnStatus.connected && match ? match[1] : null;
  } catch {
    vpnStatus.connected = false;
    vpnStatus.localIp   = null;
  }
  vpnStatus.updatedAt = new Date().toISOString();
  return vpnStatus.connected;
}

async function waitForInterface(up, seconds = 60) {
  for (let i = 0; i < seconds; i++) {
    await new Promise(r => setTimeout(r, 1000));
    const connected = await refreshVpnStatus();
    if (connected === up) return true;
  }
  return false;
}

let shouldBeConnected = false;  // true after successful connect; false after explicit disconnect

async function stopOpenvpn() {
  shouldBeConnected = false;
  try { await execAsync('pkill -TERM openvpn'); } catch { /* already stopped */ }
  await waitForInterface(false, 10);
  vpnStatus.publicIp = null;
}

// Remove ALL matching DNS-block rules (iptables -D only removes the first match).
async function clearDnsRules() {
  for (let i = 0; i < 10; i++) {
    try { await execAsync('iptables -D OUTPUT -p udp --dport 53 -o eth0 -j REJECT 2>/dev/null'); }
    catch { break; }
  }
  for (let i = 0; i < 10; i++) {
    try { await execAsync('iptables -D OUTPUT -p tcp --dport 53 -o eth0 -j REJECT 2>/dev/null'); }
    catch { break; }
  }
}

async function applyVpnDns() {
  try {
    const { stdout } = await execAsync('grep -oP "(?<=dhcp-option DNS )[\\d.]+" /tmp/openvpn.log 2>/dev/null || true');
    const servers = stdout.trim().split('\n').filter(Boolean).slice(0, 2);
    const content = servers.length
      ? servers.map(s => `nameserver ${s}`).join('\n') + '\n'
      : 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n';
    fs.writeFileSync('/etc/resolv.conf', content);
    await execAsync('iptables -A OUTPUT -p udp --dport 53 -o eth0 -j REJECT 2>/dev/null || true');
    await execAsync('iptables -A OUTPUT -p tcp --dport 53 -o eth0 -j REJECT 2>/dev/null || true');
  } catch { /* best-effort */ }
}

async function startOpenvpn(srcConfig) {
  // srcConfig = full path, e.g. /etc/openvpn/client/us/filename.ovpn
  await clearDnsRules();  // remove ALL accumulated DNS-block rules before reconnecting
  fs.writeFileSync('/etc/resolv.conf', 'nameserver 8.8.8.8\nnameserver 1.1.1.1\n');

  await execAsync(
    `sed "s|auth-user-pass|auth-user-pass ${CREDS_FILE}|g" "${srcConfig}" > "${PATCHED_CONFIG}"`
  );
  await execAsync(`openvpn --config "${PATCHED_CONFIG}" --daemon --log /tmp/openvpn.log`);
  const ok = await waitForInterface(true, 20);
  if (ok) {
    shouldBeConnected = true;
    vpnStatus.activeConfig = srcConfig;
    await applyVpnDns();
  }
  return ok;
}

// ─── API Routes (Express) ──────────────────────────────────────────────────────

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    vpn: vpnStatus.connected ? 'connected' : 'disconnected',
  });
});

const IP_SOURCES = [
  { url: 'https://checkip.amazonaws.com',      parse: t => t.trim() },
  { url: 'https://icanhazip.com',              parse: t => t.trim() },
  { url: 'https://api.ipify.org?format=json',  parse: t => JSON.parse(t).ip },
  { url: 'https://ifconfig.me/ip',             parse: t => t.trim() },
];

async function fetchPublicIp() {
  const results = await Promise.allSettled(
    IP_SOURCES.map(s =>
      axios.get(s.url, { timeout: 5000, responseType: 'text' })
        .then(r => s.parse(r.data))
    )
  );
  const ok = results.find(r => r.status === 'fulfilled' && r.value);
  return ok ? ok.value : null;
}

app.get('/api/status', async (_req, res) => {
  await refreshVpnStatus();
  if (vpnStatus.connected) {
    vpnStatus.publicIp = await fetchPublicIp();
  }
  res.json({
    success: true,
    data: {
      ...vpnStatus,
      activeConnections: activeProxyConns,
    },
  });
});

app.get('/api/locations', (_req, res) => {
  res.json({
    success: true,
    data: [
      { key: 'config1', name: 'USA - Los Angeles 1', file: 'config.ovpn' },
      { key: 'config2', name: 'USA - Los Angeles 2', file: 'config2.ovpn' },
    ],
    note: 'Pass { "config": "config1" } or { "config": "config2" } to POST /api/connect',
  });
});

app.post('/api/connect', async (req, res) => {
  if (vpnLock) {
    return res.status(409).json({ success: false, message: 'VPN operation already in progress' });
  }
  vpnLock = true;
  try {
    await refreshVpnStatus();

    const requestedKey  = req.body && req.body.config;
    const requestedFile = requestedKey ? CONFIG_MAP[requestedKey] : null;

    if (requestedKey && !requestedFile) {
      return res.status(400).json({
        success: false,
        message: `Unknown config "${requestedKey}". Valid values: ${Object.keys(CONFIG_MAP).join(', ')}`,
      });
    }

    if (vpnStatus.connected && !requestedFile) {
      return res.json({ success: true, message: 'Already connected', data: vpnStatus });
    }

    if (vpnStatus.connected) {
      console.log('[VPN] Disconnecting...');
      await stopOpenvpn();
    }

    const configPath = requestedFile
      ? `${CONFIGS_DIR}/${requestedFile}`
      : vpnStatus.activeConfig;
    console.log(`[VPN] Connecting with ${path.basename(configPath)}...`);
    const ok = await startOpenvpn(configPath);
    await refreshVpnStatus();

    let ovpnLog = '';
    try { const r = await execAsync('tail -20 /tmp/openvpn.log'); ovpnLog = r.stdout; } catch {}

    res.json({
      success: ok,
      message: ok ? `Connected using ${path.basename(configPath)}` : 'Connection timed out',
      data: vpnStatus,
      ...(ok ? {} : { ovpnLog }),
    });
  } catch (err) {
    console.error('[VPN connect error]', err.message);
    res.status(500).json({ success: false, error: err.message, data: vpnStatus });
  } finally {
    vpnLock = false;
  }
});

app.post('/api/disconnect', async (_req, res) => {
  if (vpnLock) {
    return res.status(409).json({ success: false, message: 'VPN operation already in progress' });
  }
  vpnLock = true;
  try {
    await refreshVpnStatus();
    if (!vpnStatus.connected) {
      return res.json({ success: true, message: 'VPN is already disconnected', data: vpnStatus });
    }
    console.log('[VPN] Disconnecting...');
    await stopOpenvpn();
    await refreshVpnStatus();
    res.json({ success: true, message: 'Disconnected', data: vpnStatus });
  } catch (err) {
    console.error('[VPN disconnect error]', err.message);
    res.status(500).json({ success: false, error: err.message, data: vpnStatus });
  } finally {
    vpnLock = false;
  }
});

app.get('/api/docs', (_req, res) => {
  res.json({
    port: PROXY_PORT,
    endpoints: [
      { method: 'GET',  path: '/health',          description: 'Liveness check (fast)' },
      { method: 'GET',  path: '/api/status',       description: 'VPN status + public IP lookup' },
      { method: 'GET',  path: '/api/locations',    description: 'List available OpenVPN configs' },
      { method: 'POST', path: '/api/connect',      description: 'Connect / reconnect. Body: { config: "config1"|"config2" }' },
      { method: 'POST', path: '/api/disconnect',   description: 'Disconnect from VPN' },
      { method: 'GET',  path: '/api/docs',         description: 'This documentation' },
    ],
  });
});

// ─── Combined Server (port 8888) ───────────────────────────────────────────────
//
//  One port handles three types of traffic:
//
//  URL starts with "/"        → API request  → Express
//  URL starts with "http://"  → HTTP proxy   → forward to upstream
//  Method is CONNECT          → HTTPS tunnel → raw TCP pipe

const server = http.createServer((req, res) => {
  // Set reasonable timeout to prevent zombie connections
  req.socket.setTimeout(300000);  // 5 min timeout
  res.socket.setTimeout(300000);
  // API request — path-only URL (e.g. /api/status)
  if (req.url.startsWith('/')) {
    return app(req, res);
  }

  // HTTP proxy request — full URL (e.g. GET http://example.com/path)
  if (req.url.startsWith('http://')) {
    activeProxyConns++;
    const done = once(() => { activeProxyConns = Math.max(0, activeProxyConns - 1); });
    res.on('close', done);

    const target = new URL(req.url);
    const options = {
      hostname: target.hostname,
      port: parseInt(target.port) || 80,
      path: target.pathname + target.search,
      method: req.method,
      headers: req.headers,
      agent: httpAgent,
    };

    const upstream = http.request(options, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      upstreamRes.pipe(res, { end: true, highWaterMark: 64 * 1024 });  // Reduced 128KB → 64KB
    });

    upstream.on('error', (err) => {
      console.error(`[upstream] Error: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502);
        res.end('Bad Gateway');
      }
      activeProxyConns = Math.max(0, activeProxyConns - 1);
    });

    return req.pipe(upstream, { end: true, highWaterMark: 64 * 1024 });
  }

  res.writeHead(400);
  res.end('Bad Request');
});

// HTTPS CONNECT tunnel (with timeout to prevent hangs)
server.on('connect', (req, clientSocket, head) => {
  const [host, portStr] = req.url.split(':');
  const port = parseInt(portStr) || 443;

  activeProxyConns++;
  const done = once(() => { activeProxyConns = Math.max(0, activeProxyConns - 1); });

  clientSocket.setTimeout(300000);  // 5 min timeout
  const serverSocket = net.createConnection(port, host, () => {
    serverSocket.setTimeout(300000);  // 5 min timeout
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) serverSocket.write(head);
    serverSocket.pipe(clientSocket, { end: true, highWaterMark: 64 * 1024 });  // Reduced 128KB → 64KB
    clientSocket.pipe(serverSocket, { end: true, highWaterMark: 64 * 1024 });
  });

  serverSocket.setTimeout(300000);
  serverSocket.on('close', done);
  serverSocket.on('error', (err) => { console.error(`[upstream] Error: ${err.message}`); clientSocket.destroy(); });
  serverSocket.on('timeout', () => serverSocket.destroy());
  clientSocket.on('close', done);
  clientSocket.on('error', () => serverSocket.destroy());
  clientSocket.on('timeout', () => clientSocket.destroy());
});

server.on('error', (err) => console.error('[Server error]', err.message));

server.setTimeout(300000);  // 5 min timeout (was 0 - infinite!)
server.maxHeadersCount = 0;

// Network stats tracking removed for LAN optimization

server.listen(PROXY_PORT, '0.0.0.0', () => {
  console.log(`Listening on port ${PROXY_PORT}`);
  console.log(`  Proxy → curl -x http://localhost:${PROXY_PORT} https://example.com`);
  console.log(`  API   → curl http://localhost:${PROXY_PORT}/api/docs`);
  console.log(`  Stats → curl http://localhost:${PROXY_PORT}/api/status`);
});

// ─── Auto-connect on startup ───────────────────────────────────────────────────

if (process.env.OPENVPN_CONFIG) {
  setTimeout(async () => {
    if (vpnLock) return;
    vpnLock = true;
    console.log(`[VPN] Auto-connecting: ${path.basename(process.env.OPENVPN_CONFIG)}`);
    try {
      const ok = await startOpenvpn(process.env.OPENVPN_CONFIG);
      await refreshVpnStatus();
      console.log(`[VPN] Startup connect: ${ok ? 'success' : 'timed out — OpenVPN running in background'}`);
    } catch (e) {
      console.error('[VPN] Startup connect error:', e.message);
    } finally {
      vpnLock = false;
    }
  }, 3000);
}

// ─── Auto-reconnect if OpenVPN process dies unexpectedly ──────────────────────

setInterval(async () => {
  if (!shouldBeConnected || vpnLock) return;
  try {
    await execAsync('pgrep -x openvpn');
  } catch {
    console.log('[VPN] OpenVPN process gone, auto-reconnecting…');
    vpnLock = true;
    try {
      const ok = await startOpenvpn(vpnStatus.activeConfig);
      await refreshVpnStatus();
      console.log(`[VPN] Auto-reconnect: ${ok ? 'success' : 'failed'}`);
    } catch (e) {
      console.error('[VPN] Auto-reconnect error:', e.message);
    } finally {
      vpnLock = false;
    }
  }
}, 30000);

// ─── Memory Monitoring & Graceful Restart ─────────────────────────────────────

setInterval(() => {
  const memUsage = process.memoryUsage();
  const heapUsedMb = Math.round(memUsage.heapUsed / 1024 / 1024);
  const heapTotalMb = Math.round(memUsage.heapTotal / 1024 / 1024);
  console.log(`[memory] Heap: ${heapUsedMb}MB / ${heapTotalMb}MB | RSS: ${Math.round(memUsage.rss / 1024 / 1024)}MB | Connections: ${activeProxyConns}`);

  // Graceful exit if heap exceeds 400MB (let Docker auto-restart)
  if (memUsage.heapUsed > 400 * 1024 * 1024) {
    console.error('[memory] CRITICAL: Heap exceeded 400MB, graceful shutdown initiated');
    process.exit(0);
  }

  // Warning if approaching limit
  if (memUsage.heapUsed > 300 * 1024 * 1024) {
    console.warn(`[memory] WARNING: Heap usage high (${heapUsedMb}MB)`);
  }
}, 60000);

// Track event loop lag (indicator of CPU pressure)
let lastCheck = Date.now();
setInterval(() => {
  const now = Date.now();
  const lag = now - lastCheck - 60000;
  if (lag > 1000) {
    console.warn(`[event-loop] Lag detected: ${lag}ms (possible CPU saturation)`);
  }
  lastCheck = now;
}, 60000);
