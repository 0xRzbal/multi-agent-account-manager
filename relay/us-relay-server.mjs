// Multi-Muse US relay server.
// Runs on the Contabo VPS behind nginx (WSS). Pairs app client connections
// with idle exit-agent connections from the Simular Box (Chicago, US).
// Protocol: first frame is JSON text, then raw binary frames are piped.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 18080);
const CLIENT_TOKEN = process.env.CLIENT_TOKEN || '';
const AGENT_TOKEN = process.env.AGENT_TOKEN || '';
const MAX_CLIENTS = Number(process.env.MAX_CLIENTS || 64);
const MAX_BYTES_PER_CONN = Number(process.env.MAX_BYTES_PER_CONN || 300 * 1024 * 1024);

if (!CLIENT_TOKEN || !AGENT_TOKEN) {
  console.error('CLIENT_TOKEN and AGENT_TOKEN are required');
  process.exit(1);
}

// Hosts the relay will dial. Mirrors the Muse provider allowed hosts plus
// Google OAuth helpers and the app's exit-IP probe.
const ALLOWED_SUFFIXES = [
  'muse.ai',
  'metaaivm.com',
  'meta.com',
  'meta.ai',
  'metaaiusercontent.com',
  'ecto1usercontent.com',
  'meta-agents-apps.workers.dev',
  'facebook.com',
  'fbsbx.com',
  'fbcdn.net',
  'instagram.com',
  'cdninstagram.com',
  'fb.com',
  'appleid.apple.com',
  'idmsa.apple.com',
  'accounts.google.com',
  'myaccount.google.com',
  'oauth2.googleapis.com',
  'www.googleapis.com',
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'googleusercontent.com',
  'ipinfo.io',
];

const EXTRA_ALLOWED = (process.env.EXTRA_ALLOWED_SUFFIXES || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

function hostAllowed(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h.length > 253) return false;
  return [...ALLOWED_SUFFIXES, ...EXTRA_ALLOWED].some((s) => h === s || h.endsWith('.' + s));
}

const idleAgents = [];
let activeClients = 0;

function takeAgent() {
  while (idleAgents.length) {
    const a = idleAgents.shift();
    if (a.readyState === a.OPEN && !a._assigned) return a;
  }
  return null;
}

function sendJson(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function pipePair(client, agent) {
  let bytes = 0;
  const onClient = (data, isBinary) => {
    if (!isBinary) return;
    bytes += data.length;
    if (bytes > MAX_BYTES_PER_CONN) { client.close(1008, 'byte limit'); agent.close(); return; }
    if (agent.readyState === agent.OPEN) agent.send(data, { binary: true });
  };
  const onAgent = (data, isBinary) => {
    if (!isBinary) return;
    bytes += data.length;
    if (bytes > MAX_BYTES_PER_CONN) { agent.close(1008, 'byte limit'); client.close(); return; }
    if (client.readyState === client.OPEN) client.send(data, { binary: true });
  };
  client.on('message', onClient);
  agent.on('message', onAgent);
  const cleanup = () => {
    client.off('message', onClient);
    agent.off('message', onAgent);
    try { client.close(); } catch {}
    try { agent.close(); } catch {}
  };
  client.once('close', cleanup);
  agent.once('close', cleanup);
  client.once('error', cleanup);
  agent.once('error', cleanup);
}

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/usrelay/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, idleAgents: idleAgents.filter((a) => a.readyState === a.OPEN).length, activeClients }));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const token = req.headers['x-relay-token'] || url.searchParams.get('token') || '';
  if (url.pathname === '/usrelay/agent') {
    if (token !== AGENT_TOKEN) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws._assigned = false;
      idleAgents.push(ws);
      ws.on('close', () => {
        const i = idleAgents.indexOf(ws);
        if (i >= 0) idleAgents.splice(i, 1);
      });
      ws.on('error', () => {});
    });
    return;
  }
  if (url.pathname === '/usrelay/client') {
    wss.handleUpgrade(req, socket, head, (ws) => handleClient(ws));
    return;
  }
  socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
  socket.destroy();
});

function handleClient(client) {
  if (activeClients >= MAX_CLIENTS) {
    sendJson(client, { ok: false, error: 'relay busy' });
    client.close(1013, 'busy');
    return;
  }
  activeClients += 1;
  client.once('close', () => { activeClients -= 1; });
  client.once('error', () => {});

  const firstTimer = setTimeout(() => client.close(1008, 'no connect frame'), 15000);
  client.once('message', (data, isBinary) => {
    clearTimeout(firstTimer);
    if (isBinary) { sendJson(client, { ok: false, error: 'expected connect frame' }); client.close(1008); return; }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { sendJson(client, { ok: false, error: 'bad json' }); client.close(1008); return; }
    const { token, host, port } = msg || {};
    if (token !== CLIENT_TOKEN) { sendJson(client, { ok: false, error: 'unauthorized' }); client.close(1008); return; }
    const p = Number(port);
    if (!hostAllowed(host) || !Number.isInteger(p) || p < 1 || p > 65535) {
      sendJson(client, { ok: false, error: 'target not allowed' });
      client.close(1008);
      return;
    }
    const agent = takeAgent();
    if (!agent) { sendJson(client, { ok: false, error: 'US exit offline' }); client.close(1013); return; }
    agent._assigned = true;
    const agentTimer = setTimeout(() => {
      sendJson(client, { ok: false, error: 'US exit timeout' });
      client.close(1013);
      agent.close();
    }, 20000);
    agent.once('message', (adata, aisBinary) => {
      clearTimeout(agentTimer);
      if (aisBinary) { sendJson(client, { ok: false, error: 'bad agent reply' }); client.close(1011); agent.close(); return; }
      let amsg;
      try { amsg = JSON.parse(adata.toString()); } catch { amsg = null; }
      if (!amsg || amsg.ok !== true) {
        sendJson(client, { ok: false, error: (amsg && amsg.error) || 'US exit refused' });
        client.close(1011);
        agent.close();
        return;
      }
      sendJson(client, { ok: true });
      pipePair(client, agent);
    });
    sendJson(agent, { host: String(host), port: p });
  });
}

// Keep idle agent sockets alive through nginx.
setInterval(() => {
  for (const a of [...idleAgents]) {
    if (a.readyState === a.OPEN) { try { a.ping(); } catch {} }
  }
}, 25000);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`us-relay-server listening on 127.0.0.1:${PORT}`);
});
