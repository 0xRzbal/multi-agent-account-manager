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

// ---- Standard proxy doors (SOCKS5 + HTTP CONNECT) ----
// For clients that speak ordinary proxies (e.g. the muse-switcher fork).
// Username selects the exit: "fr" = direct France, "us" = agent (Chicago).
// Password is PROXY_PASSWORD. Same allowlist and byte cap as the WSS door.
const PROXY_PASSWORD = process.env.PROXY_PASSWORD || '';
const SOCKS_PORT = Number(process.env.SOCKS_PORT || 18081);
const HTTP_PROXY_PORT = Number(process.env.HTTP_PROXY_PORT || 18082);

// Opens a target connection. cb(err, io) where io = {write, close};
// io.onData / io.onClose are assigned by the caller.
function openTarget(host, port, via, cb) {
  if (via === 'us') {
    const agent = takeAgent();
    if (!agent) { console.log(`NOAGENT host=${host} port=${port} via=proxy`); cb(new Error('no agent')); return; }
    console.log(`CONNECT host=${host} port=${port} via=agent (proxy)`);
    let greeted = false;
    const io = {
      write(buf) { if (agent.readyState === agent.OPEN) agent.send(buf); },
      close() { if (agent.readyState === agent.OPEN) agent.close(1000); },
      onData: null, onClose: null,
    };
    agent.on('message', (adata) => {
      if (!greeted) {
        let amsg;
        try { amsg = JSON.parse(adata.toString()); } catch { cb(new Error('agent greet')); return; }
        if (!amsg.ok) { console.log(`DIALERR host=${host} port=${port} via=agent err=${amsg.error || ''}`); cb(new Error('agent dial')); return; }
        greeted = true;
        cb(null, io);
        return;
      }
      if (io.onData) io.onData(adata);
    });
    agent.on('close', () => { if (io.onClose) io.onClose(); });
    agent.on('error', () => { if (io.onClose) io.onClose(); });
    agent.send(JSON.stringify({ host, port }));
    return;
  }
  console.log(`CONNECT host=${host} port=${port} (proxy)`);
  const sock = net.connect({ host, port }, () => cb(null, io));
  const io = {
    write(buf) { if (sock.writable) sock.write(buf); },
    close() { sock.destroy(); },
    onData: null, onClose: null,
  };
  sock.on('data', chunk => { if (io.onData) io.onData(chunk); });
  sock.on('error', (e) => { console.log(`DIALERR host=${host} port=${port} err=${e.code || e.message}`); if (io.onClose) io.onClose(); });
  sock.on('close', () => { if (io.onClose) io.onClose(); });
}

function proxyPipe(client, host, port, via, onReady, onFail) {
  if (active >= MAX_CLIENTS) { onFail('busy'); return; }
  if (!hostAllowed(host) || ![443, 80].includes(port)) {
    console.log(`REFUSED host=${host} port=${port} (proxy)`);
    onFail('refused');
    return;
  }
  active++;
  let bytes = 0;
  let io = null;
  let done = false;
  function finish() {
    if (done) return;
    done = true;
    active--;
    if (io) io.close();
    client.destroy();
  }
  function count(n) {
    bytes += n;
    if (bytes > MAX_BYTES) { finish(); return false; }
    return true;
  }
  openTarget(host, port, via, (err, target) => {
    if (err) { active--; onFail('dial'); return; }
    io = target;
    io.onData = chunk => { if (count(chunk.length) && client.writable) client.write(chunk); };
    io.onClose = finish;
    onReady(buf => { if (count(buf.length)) io.write(buf); });
  });
  client.on('close', finish);
  client.on('error', finish);
}

function handleSocks(client) {
  client.setTimeout(600000, () => client.destroy());
  let stage = 0; // 0 greeting, 1 auth, 2 request, 3 pipe
  let buf = Buffer.alloc(0);
  let via = 'fr';
  let sendToTarget = null;
  client.on('data', chunk => {
    if (stage === 3) { if (sendToTarget) sendToTarget(chunk); return; }
    buf = Buffer.concat([buf, chunk]);
    try {
      if (stage === 0) {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        const methods = buf.subarray(2, 2 + n);
        if (buf[0] !== 5 || !methods.includes(2)) { client.end(Buffer.from([5, 0xff])); return; }
        buf = buf.subarray(2 + n);
        stage = 1;
        client.write(Buffer.from([5, 2]));
      }
      if (stage === 1) {
        if (buf.length < 2) return;
        const ulen = buf[1];
        if (buf.length < 2 + ulen + 1) return;
        const plen = buf[2 + ulen];
        if (buf.length < 2 + ulen + 1 + plen) return;
        const user = buf.subarray(2, 2 + ulen).toString();
        const pass = buf.subarray(2 + ulen + 1, 2 + ulen + 1 + plen).toString();
        buf = buf.subarray(2 + ulen + 1 + plen);
        if (!tokenEq(pass, PROXY_PASSWORD) || !['fr', 'us'].includes(user)) {
          client.end(Buffer.from([1, 1]));
          return;
        }
        via = user;
        stage = 2;
        client.write(Buffer.from([1, 0]));
      }
      if (stage === 2) {
        if (buf.length < 4) return;
        const cmd = buf[1];
        const atyp = buf[3];
        let host = '';
        let off = 4;
        if (atyp === 1) {
          if (buf.length < off + 4 + 2) return;
          host = [...buf.subarray(off, off + 4)].join('.');
          off += 4;
        } else if (atyp === 3) {
          if (buf.length < off + 1) return;
          const ln = buf[off];
          if (buf.length < off + 1 + ln + 2) return;
          host = buf.subarray(off + 1, off + 1 + ln).toString();
          off += 1 + ln;
        } else if (atyp === 4) {
          if (buf.length < off + 16 + 2) return;
          host = buf.subarray(off, off + 16).toString('hex');
          off += 16;
        } else {
          client.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0]));
          return;
        }
        const port = buf.readUInt16BE(off);
        buf = buf.subarray(off + 2);
        if (cmd !== 1) { client.end(Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
        stage = 3;
        const rest = buf;
        buf = Buffer.alloc(0);
        proxyPipe(client, host, port, via,
          send => {
            sendToTarget = send;
            client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            if (rest.length) send(rest);
          },
          () => client.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0])));
      }
    } catch {
      client.destroy();
    }
  });
  client.on('error', () => client.destroy());
}

function handleHttpProxy(client) {
  client.setTimeout(600000, () => client.destroy());
  let buf = Buffer.alloc(0);
  let sendToTarget = null;
  client.on('data', chunk => {
    if (sendToTarget) { sendToTarget(chunk); return; }
    buf = Buffer.concat([buf, chunk]);
    const end = buf.indexOf('\r\n\r\n');
    if (end === -1) {
      if (buf.length > 16384) client.destroy();
      return;
    }
    const head = buf.subarray(0, end).toString('latin1');
    const rest = buf.subarray(end + 4);
    buf = Buffer.alloc(0);
    const lines = head.split('\r\n');
    const m = lines[0].match(/^CONNECT\s+([^\s:]+):(\d+)\s+HTTP\/1\.[01]$/i);
    if (!m) { client.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'); return; }
    const host = m[1];
    const port = Number(m[2]);
    const authLine = lines.find(l => /^proxy-authorization:/i.test(l)) || '';
    const b64 = authLine.split(/\s+/).pop() || '';
    let user = '', pass = '';
    try {
      const decoded = Buffer.from(b64, 'base64').toString();
      const i = decoded.indexOf(':');
      user = decoded.slice(0, i);
      pass = decoded.slice(i + 1);
    } catch { /* fallthrough to 407 */ }
    if (!tokenEq(pass, PROXY_PASSWORD) || !['fr', 'us'].includes(user)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="relay"\r\n\r\n');
      return;
    }
    proxyPipe(client, host, port, user,
      send => {
        sendToTarget = send;
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) send(rest);
      },
      () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  });
  client.on('error', () => client.destroy());
}

if (PROXY_PASSWORD) {
  net.createServer(handleSocks).listen(SOCKS_PORT, '0.0.0.0', () => {
    console.log(`socks5 proxy listening on 0.0.0.0:${SOCKS_PORT}`);
  });
  net.createServer(handleHttpProxy).listen(HTTP_PROXY_PORT, '0.0.0.0', () => {
    console.log(`http proxy listening on 0.0.0.0:${HTTP_PROXY_PORT}`);
  });
}
