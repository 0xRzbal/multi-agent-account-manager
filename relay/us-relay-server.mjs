// Relay server: FR single-hop exit + optional US agent exit.
// Runs on the Contabo VPS (France). App connects via WSS and sends
// {token, host, port, via?}; then raw bytes both ways.
//   via omitted/"direct": this VM dials the target (France exit).
//   via "agent": an exit agent (Simular Box, Chicago) dials the target.
// Agents keep a pool of idle WSS connections to /usrelay/agent and send the
// agent token in the x-relay-token header. Env: PORT (18080), CLIENT_TOKEN
// (required), AGENT_TOKEN (optional; enables the agent exit), MAX_CLIENTS
// (64), MAX_BYTES_PER_CONN (300 MB), EXTRA_ALLOWED_SUFFIXES (comma list).
import { WebSocketServer } from 'ws';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 18080);
const CLIENT_TOKEN = process.env.CLIENT_TOKEN || '';
const AGENT_TOKEN = process.env.AGENT_TOKEN || '';
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS || 64);
const MAX_BYTES = Number(process.env.MAX_BYTES_PER_CONN || 300 * 1024 * 1024);
const EXTRA = (process.env.EXTRA_ALLOWED_SUFFIXES || '').split(',').map(s => s.trim()).filter(Boolean);

if (!CLIENT_TOKEN) { console.error('CLIENT_TOKEN required'); process.exit(1); }

// Target allowlist: only hosts the app legitimately needs.
const ALLOWED_SUFFIXES = [
  'muse.ai', 'meta.ai', 'museai.com', 'metaaivm.com', 'cloudfront.net', 'facebook.net', 'fbthirdpartypixel.com',
  'anthropic.com', 'claudeusercontent.com',
  'facebook.com', 'fbcdn.net', 'instagram.com', 'cdninstagram.com',
  'meta.com', 'metacdn.net',
  'google.com', 'googleapis.com', 'gstatic.com', 'googleusercontent.com',
  'ipinfo.io',
  ...EXTRA,
];

function hostAllowed(host) {
  const h = String(host || '').toLowerCase();
  if (!h || h.length > 253) return false;
  return ALLOWED_SUFFIXES.some(s => h === s || h.endsWith('.' + s));
}

function tokenEq(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

let active = 0;
const idleAgents = new Set();

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/usrelay/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, active, idleAgents: idleAgents.size }));
    return;
  }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  if (req.url.startsWith('/usrelay/agent')) {
    if (!tokenEq(req.headers['x-relay-token'], AGENT_TOKEN)) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, ws => handleAgent(ws));
    return;
  }
  if (!req.url.startsWith('/usrelay/client')) { socket.destroy(); return; }
  if (active >= MAX_CLIENTS) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => handleClient(ws));
});

function handleAgent(ws) {
  idleAgents.add(ws);
  ws.on('close', () => idleAgents.delete(ws));
  ws.on('error', () => idleAgents.delete(ws));
}

function takeAgent() {
  for (const ws of idleAgents) {
    idleAgents.delete(ws);
    if (ws.readyState === ws.OPEN) return ws;
  }
  return null;
}

function handleClient(ws) {
  active++;
  let target = null; // net.Socket (direct) or agent WebSocket
  let targetIsAgent = false;
  let bytes = 0;
  let greeted = false;
  let agentGreeted = false;
  const greetTimer = setTimeout(() => { if (!greeted) ws.close(4408); }, 10000);

  function cleanup() {
    if (target) {
      if (targetIsAgent) { if (target.readyState === target.OPEN) target.close(1000); }
      else target.destroy();
      target = null;
    }
    if (ws.readyState === ws.OPEN) ws.close(1000);
  }

  function countBytes(n) {
    bytes += n;
    if (bytes > MAX_BYTES) { cleanup(); return false; }
    return true;
  }

  ws.on('message', (data, isBinary) => {
    if (!greeted) {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { ws.close(4400); return; }
      if (!tokenEq(msg.token, CLIENT_TOKEN)) { ws.close(4401); return; }
      const host = String(msg.host || '');
      const port = Number(msg.port || 443);
      if (!hostAllowed(host) || ![443, 80].includes(port)) { console.log(`REFUSED host=${host} port=${port}`); ws.close(4403); return; }
      greeted = true;
      clearTimeout(greetTimer);
      if (msg.via === 'agent') {
        const agent = takeAgent();
        if (!agent) { console.log(`NOAGENT host=${host} port=${port}`); ws.send(JSON.stringify({ ok: false })); ws.close(4503); return; }
        console.log(`CONNECT host=${host} port=${port} via=agent`);
        target = agent;
        targetIsAgent = true;
        agent.on('message', (adata) => {
          if (!agentGreeted) {
            let amsg;
            try { amsg = JSON.parse(adata.toString()); } catch { cleanup(); return; }
            if (!amsg.ok) { console.log(`DIALERR host=${host} port=${port} via=agent err=${amsg.error || ''}`); if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ok: false })); cleanup(); return; }
            agentGreeted = true;
            if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ok: true }));
            return;
          }
          if (!countBytes(adata.length)) return;
          if (ws.readyState === ws.OPEN) ws.send(adata);
        });
        agent.on('close', () => { if (ws.readyState === ws.OPEN) ws.close(1000); });
        agent.on('error', () => cleanup());
        agent.send(JSON.stringify({ host, port }));
        return;
      }
      console.log(`CONNECT host=${host} port=${port}`);
      target = net.connect({ host, port }, () => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ok: true }));
      });
      target.on('data', chunk => {
        if (!countBytes(chunk.length)) return;
        if (ws.readyState === ws.OPEN) ws.send(chunk);
      });
      target.on('error', (e) => { console.log(`DIALERR host=${host} port=${port} err=${e.code || e.message}`); if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ok: false })); cleanup(); });
      target.on('close', () => { if (ws.readyState === ws.OPEN) ws.close(1000); });
      return;
    }
    if (targetIsAgent) {
      if (!countBytes(data.length)) return;
      if (target && target.readyState === target.OPEN) target.send(data);
    } else if (target && target.writable) {
      if (!countBytes(data.length)) return;
      target.write(data);
    }
  });

  ws.on('close', () => {
    active--;
    clearTimeout(greetTimer);
    if (target) {
      if (targetIsAgent) { if (target.readyState === target.OPEN) target.close(1000); }
      else target.destroy();
    }
  });
  ws.on('error', () => { if (target && !targetIsAgent) target.destroy(); });
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`us-relay listening on 127.0.0.1:${PORT}`);
});
