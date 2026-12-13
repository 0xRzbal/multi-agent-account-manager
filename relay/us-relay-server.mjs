// US relay server (single-hop, runs ON the US exit VM).
// App connects via WSS, sends {token, host, port}, then raw bytes both ways.
// The VM dials the target directly, so egress IP = this VM's US IP.
// Env: PORT (default 18080), CLIENT_TOKEN (required), MAX_CLIENTS (64),
//      MAX_BYTES_PER_CONN (300 MB), EXTRA_ALLOWED_SUFFIXES (comma list).
import { WebSocketServer } from 'ws';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

const PORT = Number(process.env.PORT || 18080);
const CLIENT_TOKEN = process.env.CLIENT_TOKEN || '';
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

function tokenOk(given) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(CLIENT_TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

let active = 0;

const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/usrelay/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, active }));
    return;
  }
  res.writeHead(404); res.end();
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  if (!req.url.startsWith('/usrelay/client')) { socket.destroy(); return; }
  if (active >= MAX_CLIENTS) { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, ws => handleClient(ws));
});

function handleClient(ws) {
  active++;
  let target = null;
  let bytes = 0;
  let greeted = false;
  const greetTimer = setTimeout(() => { if (!greeted) ws.close(4408); }, 10000);

  ws.on('message', (data, isBinary) => {
    if (!greeted) {
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { ws.close(4400); return; }
      if (!tokenOk(msg.token)) { ws.close(4401); return; }
      const host = String(msg.host || '');
      const port = Number(msg.port || 443);
      if (!hostAllowed(host) || ![443, 80].includes(port)) { console.log(`REFUSED host=${host} port=${port}`); ws.close(4403); return; }
      console.log(`CONNECT host=${host} port=${port}`);
      greeted = true;
      clearTimeout(greetTimer);
      target = net.connect({ host, port }, () => {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ok: true }));
      });
      target.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) { cleanup(); return; }
        if (ws.readyState === ws.OPEN) ws.send(chunk);
      });
      target.on('error', (e) => { console.log(`DIALERR host=${host} port=${port} err=${e.code || e.message}`); if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ ok: false })); cleanup(); });
      target.on('close', () => { if (ws.readyState === ws.OPEN) ws.close(1000); });
      return;
    }
    if (target && target.writable) {
      bytes += data.length;
      if (bytes > MAX_BYTES) { cleanup(); return; }
      target.write(data);
    }
  });

  function cleanup() {
    if (target) { target.destroy(); target = null; }
    if (ws.readyState === ws.OPEN) ws.close(1000);
  }

  ws.on('close', () => { active--; clearTimeout(greetTimer); if (target) target.destroy(); });
  ws.on('error', () => { if (target) target.destroy(); });
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`us-relay listening on 127.0.0.1:${PORT}`);
});
