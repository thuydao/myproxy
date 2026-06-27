const express = require('express');
const axios   = require('axios');
const http    = require('http');
const path    = require('path');
const fs      = require('fs');
const dns     = require('dns').promises;

const app  = express();
const PORT = parseInt(process.env.DASHBOARD_PORT || '9000');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ─── Host IP ──────────────────────────────────────────────────────────────────

let HOST_IP = process.env.HOST_IP || null;

async function detectHostIp() {
  if (HOST_IP) { console.log(`[host-ip] Using env: ${HOST_IP}`); return; }
  try {
    const { address } = await dns.lookup('host.docker.internal');
    HOST_IP = address;
    console.log(`[host-ip] Detected: ${HOST_IP}`);
  } catch {
    HOST_IP = 'localhost';
    console.warn('[host-ip] Could not detect, using localhost.');
  }
}

// ─── Proxy registry ───────────────────────────────────────────────────────────

const PROXIES_FILE = process.env.PROXIES_FILE || path.join(__dirname, 'proxies.json');

function loadProxies() {
  try {
    const raw = fs.readFileSync(PROXIES_FILE, 'utf8').replace(/^﻿/, '');
    return JSON.parse(raw);
  } catch (e) {
    console.error('[proxies] Failed to load proxies.json:', e.message);
    return [];
  }
}

let PROXIES = loadProxies();
console.log(`[proxies] Loaded ${PROXIES.length} proxies`);

function proxyById(id) { return PROXIES.find(p => p.id === id); }

// ─── Docker socket ────────────────────────────────────────────────────────────

function dockerRequest(method, reqPath, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: '/var/run/docker.sock', path: reqPath, method,
      headers: { 'Content-Type': 'application/json' },
    }, (res) => {
      let data = '';
      res.on('data', d => (data += d));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

// ─── Proxy API helper ─────────────────────────────────────────────────────────

async function proxyCall(proxy, method, endpoint, body = null) {
  const url     = `http://${proxy.host}:${proxy.port}${endpoint}`;
  // Match server timeouts: 5min=300000ms, add 30s buffer for network
  const timeout = endpoint.includes('connect') ? 65000 : endpoint.includes('status') ? 20000 : 10000;
  const res     = await axios({ method, url, data: body, timeout, validateStatus: () => true });
  return { status: res.status, data: res.data };
}

// ─── SSE broadcast ────────────────────────────────────────────────────────────

const sseClients = new Set();

// Source-of-truth per-proxy state — lets new SSE clients get a full snapshot
const proxyHealthState = {};

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (data) => { try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {} };

  // Send current full snapshot immediately so new client isn't blank
  if (Object.keys(proxyHealthState).length > 0) {
    send({ type: 'health', data: Object.values(proxyHealthState) });
  }

  sseClients.add(send);
  console.log(`[sse] Client connected (total: ${sseClients.size})`);

  const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch {} }, 15000);
  req.on('close', () => {
    sseClients.delete(send);
    clearInterval(hb);
    console.log(`[sse] Client disconnected (total: ${sseClients.size})`);
  });
});

// Broadcast all proxies (full poll result)
function broadcast(msg) {
  if (msg.type === 'health') {
    msg.data.forEach(r => { proxyHealthState[r.id] = r; });
  }
  sseClients.forEach(send => send(msg));
}

// Broadcast a single proxy update (from Docker event reaction)
function broadcastOne(result) {
  proxyHealthState[result.id] = result;
  const msg = { type: 'health', data: [result] };
  sseClients.forEach(send => send(msg));
}

// ─── Health poll ──────────────────────────────────────────────────────────────

const publicIpCache  = {};  // { [proxyId]: string | null }
const connectedState = {};  // { [proxyId]: boolean }
const pollFailCount  = {};  // { [proxyId]: number } consecutive health-check failures
const recoveryAttempts = {}; // { [proxyId]: { count, lastAttempt, nextRetry } }
let pollActive = false;

const startTime = Date.now();
const STARTUP_GRACE_PERIOD = 120000; // 2 min - skip recovery during startup
const FAILURE_THRESHOLD = 3; // Require 3 consecutive failures before recovery

const AUTO_RECOVERY_ENABLED = process.env.AUTO_RECOVERY !== 'false';
const MAX_RECOVERY_ATTEMPTS = 3;
const HEALTH_POLL_INTERVAL = parseInt(process.env.HEALTH_POLL_INTERVAL || '90') * 1000; // 90s (was 30s)
const IP_POLL_INTERVAL = parseInt(process.env.IP_POLL_INTERVAL || '300') * 1000; // 300s (was 120s)

async function pollAll() {
  if (pollActive) return;
  pollActive = true;
  const inStartupGrace = Date.now() - startTime < STARTUP_GRACE_PERIOD;
  try {
    const BATCH = 12; // Increased from 5 to reduce total polling time (5 batches instead of 11)
    const all = [];
    for (let i = 0; i < PROXIES.length; i += BATCH) {
      const batch = PROXIES.slice(i, i + BATCH);
      const results = await Promise.allSettled(
        batch.map(async (p) => {
          try {
            const { data } = await proxyCall(p, 'GET', '/health');
            const isConn = data.vpn === 'connected';
            pollFailCount[p.id] = 0;
            connectedState[p.id] = isConn;
            if (!isConn) publicIpCache[p.id] = null;

            // Reset recovery counter on successful health check
            recoveryAttempts[p.id] = { count: 0, lastAttempt: 0 };

            // Skip recovery during startup grace period
            if (!isConn && AUTO_RECOVERY_ENABLED && !inStartupGrace) {
              attemptRecovery(p);
            }

            return {
              id:                p.id,
              online:            true,
              connected:         isConn,
              localIp:           data.localIp || null,
              activeConnections: data.activeConnections ?? 0,
              publicIp:          publicIpCache[p.id] || proxyHealthState[p.id]?.publicIp || null,
              network:           data.network || {},
            };
          } catch {
            pollFailCount[p.id] = (pollFailCount[p.id] || 0) + 1;
            const prev = proxyHealthState[p.id];
            // Require multiple failures before marking offline (reduce false positives)
            if (pollFailCount[p.id] < FAILURE_THRESHOLD && prev?.online) {
              return { ...prev, publicIp: publicIpCache[p.id] || prev.publicIp || null };
            }
            connectedState[p.id] = false;
            return { id: p.id, online: false, connected: false, localIp: null, activeConnections: 0,
                     publicIp: publicIpCache[p.id] || prev?.publicIp || null, network: {} };
          }
        })
      );
      all.push(...results);
    }
    broadcast({ type: 'health', data: all.map(r => r.value) });
  } finally {
    pollActive = false;
  }
}

// Poll a single proxy and push result immediately via SSE
async function pollOne(proxy) {
  const inStartupGrace = Date.now() - startTime < STARTUP_GRACE_PERIOD;
  try {
    const { data } = await proxyCall(proxy, 'GET', '/health');
    const isConn = data.vpn === 'connected';
    connectedState[proxy.id] = isConn;
    if (!isConn) publicIpCache[proxy.id] = null;

    // Reset recovery counter on successful health check
    recoveryAttempts[proxy.id] = { count: 0, lastAttempt: 0 };

    broadcastOne({
      id:                proxy.id,
      online:            true,
      connected:         isConn,
      localIp:           data.localIp || null,
      activeConnections: data.activeConnections ?? 0,
      publicIp:          publicIpCache[proxy.id] || null,
      network:           data.network || {},
    });
  } catch (err) {
    connectedState[proxy.id] = false;
    broadcastOne({ id: proxy.id, online: false, connected: false, localIp: null, activeConnections: 0, publicIp: null, network: {} });

    // Skip recovery during startup grace period
    if (AUTO_RECOVERY_ENABLED && !inStartupGrace) {
      attemptRecovery(proxy);
    }
  }
}

// ─── Auto-Recovery ────────────────────────────────────────────────────────────

async function attemptRecovery(proxy) {
  const now = Date.now();
  const attempts = recoveryAttempts[proxy.id] || { count: 0, lastAttempt: 0, nextRetry: 0 };

  // Don't attempt if already at max retries or retry cooldown not expired
  if (attempts.count >= MAX_RECOVERY_ATTEMPTS || now < attempts.nextRetry) {
    return;
  }

  attempts.count++;
  attempts.lastAttempt = now;
  // Exponential backoff: 10s, 30s, 60s (reduced CPU churn)
  const backoffMs = 10000 * Math.pow(2, Math.max(0, attempts.count - 1));
  attempts.nextRetry = now + backoffMs;
  recoveryAttempts[proxy.id] = attempts;

  console.log(`[recovery] Attempting recovery for ${proxy.id} (attempt ${attempts.count}/${MAX_RECOVERY_ATTEMPTS})`);

  // First try: VPN reconnect (if container online)
  if (attempts.count === 1) {
    try {
      console.log(`[recovery] ${proxy.id}: Trying VPN reconnect...`);
      const { status } = await proxyCall(proxy, 'POST', '/api/connect', {});
      if (status >= 200 && status < 300) {
        console.log(`[recovery] ${proxy.id}: VPN reconnect successful`);
        // Poll after reconnect
        setTimeout(() => pollOne(proxy), 3000);
        return;
      }
    } catch (err) {
      console.log(`[recovery] ${proxy.id}: VPN reconnect failed: ${err.message}`);
    }
  }

  // Second/Third try: Container restart
  if (attempts.count >= 2) {
    try {
      console.log(`[recovery] ${proxy.id}: Restarting container ${proxy.container}...`);
      const result = await dockerRequest('POST', `/containers/${proxy.container}/restart`);
      if (result.status === 204 || result.status === 200) {
        console.log(`[recovery] ${proxy.id}: Container restart initiated`);
        // Poll after restart to detect online status
        [2000, 5000, 10000, 15000].forEach(ms => setTimeout(() => pollOne(proxy), ms));
      } else {
        console.log(`[recovery] ${proxy.id}: Container restart failed with status ${result.status}`);
      }
    } catch (err) {
      console.log(`[recovery] ${proxy.id}: Container restart error: ${err.message}`);
    }
  }
}

// Poll public IPs for connected proxies (slow — calls ipify inside container).
// Broadcasts each proxy individually via broadcastOne as results arrive,
// so there's no dependency on pollActive and no race with pollAll.
let pollIpsActive = false;

async function pollPublicIps() {
  if (pollIpsActive) return;
  pollIpsActive = true;
  try {
    const toFetch = PROXIES.filter(p => connectedState[p.id]);
    if (toFetch.length === 0) return;
    console.log(`[public-ip] Fetching IPs for ${toFetch.length} connected proxies…`);
    await Promise.allSettled(
      toFetch.map(async (p) => {
        try {
          const { data } = await proxyCall(p, 'GET', '/api/status');
          const newIp = data.data?.publicIp || null;
          if (!newIp) return;                    // don't overwrite good IP with null
          if (newIp === publicIpCache[p.id]) return;  // no change, skip broadcast
          publicIpCache[p.id] = newIp;
          const cur = proxyHealthState[p.id];
          if (cur) broadcastOne({ ...cur, publicIp: newIp });
        } catch {}
      })
    );
  } finally {
    pollIpsActive = false;
  }
}

// ─── Docker Events (instant container state detection) ────────────────────────

function listenDockerEvents() {
  const filters = encodeURIComponent(JSON.stringify({
    type:  ['container'],
    event: ['start', 'stop', 'die', 'kill'],
  }));
  const req = http.request({
    socketPath: '/var/run/docker.sock',
    path:       `/events?filters=${filters}`,
    method:     'GET',
  }, (res) => {
    let buf = '';
    res.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop();  // keep partial last line
      lines.filter(Boolean).forEach(line => {
        try { handleDockerEvent(JSON.parse(line)); } catch {}
      });
    });
    res.on('end', () => {
      console.log('[docker-events] Stream ended, reconnecting…');
      setTimeout(listenDockerEvents, 2000);
    });
  });
  req.on('error', (err) => {
    console.error('[docker-events] Error:', err.message, '— retrying in 5s');
    setTimeout(listenDockerEvents, 5000);
  });
  req.end();
}

function handleDockerEvent(event) {
  const name  = event.Actor?.Attributes?.name;
  const proxy = PROXIES.find(p => p.container === name);
  if (!proxy) return;

  const action = event.Action;
  console.log(`[docker-event] ${name}: ${action}`);

  if (action === 'start') {
    // Container just started — VPN takes ~20-30s to connect.
    // Poll at 2s (detect online), 12s, 22s, 32s (detect VPN connected).
    [2000, 12000, 22000, 32000].forEach(ms => setTimeout(() => pollOne(proxy), ms));
  }

  if (action === 'stop' || action === 'die' || action === 'kill') {
    // Mark offline immediately — no need to wait for next poll cycle
    connectedState[proxy.id] = false;
    publicIpCache[proxy.id]  = null;
    broadcastOne({ id: proxy.id, online: false, connected: false, localIp: null, activeConnections: 0, publicIp: null, network: {} });
  }
}

// Poll intervals with DDoS protection (configurable via env vars)
setInterval(pollAll, HEALTH_POLL_INTERVAL);
setInterval(pollPublicIps, IP_POLL_INTERVAL);
setTimeout(pollAll, 1000);
setTimeout(pollPublicIps, 5000);

console.log(`[polling] Health check: ${HEALTH_POLL_INTERVAL / 1000}s | IP check: ${IP_POLL_INTERVAL / 1000}s`);

// ─── REST routes ──────────────────────────────────────────────────────────────

app.get('/api/config', (_req, res) => {
  res.json({ hostIp: HOST_IP || 'localhost' });
});

app.get('/api/proxies/list', (_req, res) => {
  res.json({ success: true, data: PROXIES });
});

app.post('/api/proxies/reload', (_req, res) => {
  PROXIES = loadProxies();
  console.log(`[proxies] Reloaded: ${PROXIES.length}`);
  res.json({ success: true, count: PROXIES.length });
});

app.post('/api/proxies/refresh-ips', (_req, res) => {
  pollPublicIps();
  res.json({ success: true, message: 'Refreshing public IPs in background' });
});

// Refresh the public IP of a single proxy
app.post('/api/proxies/:id/refresh-ip', async (req, res) => {
  const proxy = proxyById(req.params.id);
  if (!proxy) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const { data } = await proxyCall(proxy, 'GET', '/api/status');
    const newIp = data.data?.publicIp || null;
    if (newIp) {
      publicIpCache[proxy.id] = newIp;
      const cur = proxyHealthState[proxy.id];
      if (cur) broadcastOne({ ...cur, publicIp: newIp });
    }
    res.json({ success: true, publicIp: newIp });
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

// Full status including public IP (slow — used for manual debug)
app.get('/api/proxies', async (_req, res) => {
  const results = await Promise.allSettled(
    PROXIES.map(async (p) => {
      try {
        const { data } = await proxyCall(p, 'GET', '/api/status');
        return { ...p, online: true, vpn: data.data };
      } catch {
        return { ...p, online: false, vpn: null };
      }
    })
  );
  res.json({ success: true, data: results.map(r => r.value) });
});

app.get('/api/proxies/:id/status', async (req, res) => {
  const proxy = proxyById(req.params.id);
  if (!proxy) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const { data } = await proxyCall(proxy, 'GET', '/api/status');
    res.json({ success: true, data: { ...proxy, online: true, vpn: data.data } });
  } catch {
    res.json({ success: true, data: { ...proxy, online: false, vpn: null } });
  }
});

app.post('/api/proxies/:id/connect', async (req, res) => {
  const proxy = proxyById(req.params.id);
  if (!proxy) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const { status, data } = await proxyCall(proxy, 'POST', '/api/connect');
    console.log(`[connect ${proxy.id}] ${status}:`, data?.message || data?.error);
    res.status(status >= 200 && status < 300 ? 200 : status).json(data);
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

app.post('/api/proxies/:id/disconnect', async (req, res) => {
  const proxy = proxyById(req.params.id);
  if (!proxy) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const { status, data } = await proxyCall(proxy, 'POST', '/api/disconnect');
    console.log(`[disconnect ${proxy.id}] ${status}:`, data?.message || data?.error);
    res.status(status >= 200 && status < 300 ? 200 : status).json(data);
  } catch (err) {
    res.status(502).json({ success: false, error: err.message });
  }
});

app.post('/api/proxies/:id/start', async (req, res) => {
  const proxy = proxyById(req.params.id);
  if (!proxy) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const result = await dockerRequest('POST', `/containers/${proxy.container}/start`);
    res.json({ success: result.status === 204 || result.status === 304, dockerStatus: result.status });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/proxies/:id/restart', async (req, res) => {
  const proxy = proxyById(req.params.id);
  if (!proxy) return res.status(404).json({ success: false, message: 'Not found' });
  try {
    const result = await dockerRequest('POST', `/containers/${proxy.container}/restart`);
    if (result.status === 204 || result.status === 200) {
      res.json({ success: true, message: `${proxy.container} restarting…` });
    } else {
      res.status(500).json({ success: false, message: `Docker returned ${result.status}` });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

detectHostIp().then(() => {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Dashboard listening on port ${PORT}`);
    console.log(`SSE endpoint: http://host:${PORT}/api/events`);
  });
  listenDockerEvents();
});
