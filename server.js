import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import QRCode from 'qrcode';
import selfsigned from 'selfsigned';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERT_DIR = path.join(__dirname, '.cert');

// On a hosting platform the platform terminates HTTPS and forwards plain HTTP to PORT,
// so there is no self-signed certificate and links use the site's public address.
const HOSTED = Boolean(
  process.env.HOSTED || process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME || process.env.K_SERVICE,
);
const HTTP_PORT = Number(process.env.PORT || 3000);
const HTTPS_PORT = Number(process.env.HTTPS_PORT || 3443);
const LAN_IP = HOSTED ? null : process.env.HOST_IP || findLanIp();
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const LAN_ORIGIN = `https://${LAN_IP}:${HTTPS_PORT}`;
const HOST_RE = /^[A-Za-z0-9.-]+(:\d+)?$/;
const DEFAULT_ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const CF_TURN_KEY_TOKEN = process.env.CF_TURN_KEY_TOKEN || '';
const CF_TURN_TTL_S = 24 * 60 * 60;
const CF_TURN_REFRESH_MS = 12 * 60 * 60 * 1000;
let iceServers = parseIceServers(process.env.ICE_SERVERS);

function findLanIp() {
  const candidates = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if ((a.family !== 'IPv4' && a.family !== 4) || a.internal) continue;
      let score = 0;
      if (a.address.startsWith('192.168.')) score += 3;
      else if (a.address.startsWith('10.')) score += 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score += 1;
      if (/wi-?fi|wlan|wireless|^en\d|^eth|ethernet/i.test(name)) score += 2;
      if (/vethernet|virtual|vmware|vbox|docker|wsl|hyper-v|tailscale|zerotier|bluetooth/i.test(name)) score -= 10;
      if (a.address.startsWith('169.254.')) score -= 20;
      candidates.push({ address: a.address, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0]?.address || 'localhost';
}

// Accepts strict JSON or the JavaScript snippet TURN providers show, e.g.
// `iceServers: [{ urls: "turn:...", username: '...', credential: "..." },]`.
function parseIceServers(raw) {
  if (!raw || !raw.trim()) return DEFAULT_ICE_SERVERS;
  let text = raw
    .trim()
    .replace(/^(?:const|let|var)\s+\w+\s*=\s*/, '')
    .replace(/^iceServers\s*[:=]\s*/, '')
    .replace(/[;,\s]+$/, '');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    text = text
      .replace(/'([^'\\]*)'/g, (_, s) => JSON.stringify(s))
      .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')
      .replace(/,\s*([\]}])/g, '$1');
    try {
      parsed = JSON.parse(text);
    } catch {
      console.warn('ICE_SERVERS could not be read; using the default STUN server.');
      return DEFAULT_ICE_SERVERS;
    }
  }
  if (parsed && !Array.isArray(parsed)) parsed = parsed.iceServers ?? [parsed];
  const valid = (Array.isArray(parsed) ? parsed : []).filter((s) => {
    const urls = [].concat(s?.urls ?? s?.url ?? []);
    return urls.length > 0 && urls.every((u) => typeof u === 'string' && /^(stun|turns?):/.test(u));
  });
  if (!valid.length) {
    console.warn('ICE_SERVERS has no stun:/turn: entries; using the default STUN server.');
    return DEFAULT_ICE_SERVERS;
  }
  return valid;
}

function describeIceServers(list) {
  const urls = list.flatMap((s) => [].concat(s.urls ?? s.url ?? []));
  const turn = urls.filter((u) => /^turns?:/.test(u)).length;
  return `${urls.length - turn} STUN and ${turn} TURN address${turn === 1 ? '' : 'es'}`;
}

// Cloudflare issues short-lived TURN credentials; the key token never leaves this server.
async function refreshCloudflareTurn() {
  try {
    const res = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(CF_TURN_KEY_ID)}/credentials/generate-ice-servers`, {
      method: 'POST',
      headers: { authorization: `Bearer ${CF_TURN_KEY_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: CF_TURN_TTL_S }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Cloudflare answered ${res.status}${res.status === 401 || res.status === 403 || res.status === 404 ? ' (check CF_TURN_KEY_ID and CF_TURN_KEY_TOKEN)' : ''}`);
    const body = await res.json();
    const list = [].concat(body.iceServers ?? []);
    if (!list.length) throw new Error('Cloudflare returned no ICE servers');
    iceServers = list;
    console.log(`Cloudflare TURN credentials refreshed: ${describeIceServers(iceServers)}.`);
  } catch (err) {
    console.warn(`Could not get Cloudflare TURN credentials: ${err.message}. Retrying in 5 minutes.`);
    setTimeout(refreshCloudflareTurn, 5 * 60_000).unref();
  }
}

async function loadCertificate() {
  const keyPath = path.join(CERT_DIR, 'key.pem');
  const certPath = path.join(CERT_DIR, 'cert.pem');
  const metaPath = path.join(CERT_DIR, 'meta.json');
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (meta.ip === LAN_IP && new Date(meta.expires) > new Date()) {
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    }
  } catch {
    // No usable certificate yet.
  }

  const notBeforeDate = new Date();
  const notAfterDate = new Date(notBeforeDate);
  notAfterDate.setDate(notAfterDate.getDate() + 365);
  const altNames = [
    { type: 2, value: 'localhost' },
    { type: 7, ip: '127.0.0.1' },
  ];
  if (/^\d+\.\d+\.\d+\.\d+$/.test(LAN_IP)) altNames.push({ type: 7, ip: LAN_IP });

  const pems = await selfsigned.generate([{ name: 'commonName', value: LAN_IP }], {
    keySize: 2048,
    algorithm: 'sha256',
    notBeforeDate,
    notAfterDate,
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames },
    ],
  });

  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(keyPath, pems.private);
  fs.writeFileSync(certPath, pems.cert);
  fs.writeFileSync(metaPath, JSON.stringify({ ip: LAN_IP, expires: notAfterDate.toISOString() }));
  return { key: pems.private, cert: pems.cert };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
};

// One app, two layouts: an iOS-style one for phones and a macOS-style one for everything else.
// ?view=mobile or ?view=desktop overrides the guess.
function pickLayout(req) {
  const view = new URL(req.url, 'http://local').searchParams.get('view');
  if (view === 'mobile') return '/mobile.html';
  if (view === 'desktop') return '/desktop.html';
  const ua = req.headers['user-agent'] || '';
  return /iPhone|iPod|Android.*Mobile|Mobi/i.test(ua) ? '/mobile.html' : '/desktop.html';
}

function originFor(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  if (!HOSTED) return LAN_ORIGIN;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return HOST_RE.test(host) ? `https://${host}` : '';
}

function serveStatic(req, res) {
  if (HOSTED && req.headers['x-forwarded-proto'] === 'http') {
    const origin = originFor(req);
    if (origin) {
      res.writeHead(301, { location: origin + req.url }).end();
      return;
    }
  }

  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://local').pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }

  if (pathname === '/' || pathname === '/s' || pathname.startsWith('/s/')) pathname = pickLayout(req);

  const filePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end();
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      vary: 'user-agent',
    });
    res.end(data);
  });
}

// A room is a set of equal devices: any of them can send to and receive from any other.
// Each device picks a stable id, so a dropped WebSocket can rejoin without tearing
// down a working WebRTC link. For every pair, the device with the smaller id makes
// the WebRTC offer, so two devices never offer to each other at the same time.

const rooms = new Map();
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I
const CODE_RE = /^[A-Z2-9]{4}$/;
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const KINDS = new Set(['phone', 'tablet', 'computer']);
const EMPTY_ROOM_GRACE_MS = 5 * 60_000; // keep an empty room's code reserved for a while

function newCode() {
  let code;
  do {
    code = Array.from(crypto.randomBytes(4), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  } while (rooms.has(code));
  return code;
}

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function cleanName(name, fallback) {
  const s = typeof name === 'string' ? name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, 40) : '';
  return s || fallback;
}

function describe(ws) {
  return { id: ws.id, name: ws.name, kind: ws.kind };
}

async function handleMessage(ws, msg) {
  if (msg.type === 'hello') return onHello(ws, msg);
  const room = rooms.get(ws.code);
  if (!room || room.members.get(ws.id) !== ws) return undefined;
  if (msg.type === 'signal' && msg.data != null) {
    send(room.members.get(msg.to), { type: 'signal', from: ws.id, data: msg.data });
  } else if (msg.type === 'relink') {
    send(room.members.get(msg.to), { type: 'relink', from: ws.id });
  } else if (msg.type === 'rename') {
    ws.name = cleanName(msg.name, ws.name);
    for (const m of room.members.values()) if (m !== ws) send(m, { type: 'member-renamed', id: ws.id, name: ws.name });
  }
  return undefined;
}

async function onHello(ws, msg) {
  if (ws.code) return;

  let code = typeof msg.code === 'string' ? msg.code.toUpperCase() : '';
  let room = CODE_RE.test(code) ? rooms.get(code) : undefined;
  let created = false;
  if (!room) {
    if (code && !msg.create) {
      send(ws, { type: 'error', reason: 'no-room', message: `No device is using the code ${code}.` });
      return;
    }
    if (!CODE_RE.test(code) || rooms.has(code)) code = newCode();
    room = { members: new Map(), emptyTimer: null };
    rooms.set(code, room);
    created = true;
  }
  clearTimeout(room.emptyTimer);
  room.emptyTimer = null;

  const id = typeof msg.id === 'string' && ID_RE.test(msg.id) ? msg.id : crypto.randomUUID();
  const previous = room.members.get(id);
  if (previous && previous !== ws) {
    previous.code = null; // so its close handler stays quiet
    previous.terminate();
  }

  ws.id = id;
  ws.code = code;
  ws.name = cleanName(msg.name, 'Device');
  ws.kind = KINDS.has(msg.kind) ? msg.kind : 'computer';

  const others = [...room.members.values()].filter((m) => m !== ws && m.id !== id);
  room.members.set(id, ws);

  const url = `${ws.origin}/s/${code}`;
  const qr = await QRCode.toString(url, {
    type: 'svg',
    margin: 0,
    errorCorrectionLevel: 'M',
    color: { dark: '#000000', light: '#ffffff' },
  });
  send(ws, {
    type: 'welcome',
    code,
    id,
    created,
    url,
    qr,
    joinBase: `${ws.origin}/s`,
    iceServers,
    members: others.map(describe),
  });

  // hasLink tells each existing member whether this device still holds a working
  // direct link to it (a WebSocket blip) or needs a fresh one (a reload).
  const hasLinks = new Set(Array.isArray(msg.hasLinks) ? msg.hasLinks.filter((x) => typeof x === 'string') : []);
  for (const m of others) send(m, { type: 'member-joined', ...describe(ws), hasLink: hasLinks.has(m.id) });
}

function onClose(ws) {
  const room = rooms.get(ws.code);
  if (!room || room.members.get(ws.id) !== ws) return;
  room.members.delete(ws.id);
  for (const m of room.members.values()) send(m, { type: 'member-left', id: ws.id });
  if (room.members.size === 0) {
    const code = ws.code;
    room.emptyTimer = setTimeout(() => {
      if (rooms.get(code) === room && room.members.size === 0) rooms.delete(code);
    }, EMPTY_ROOM_GRACE_MS);
  }
}

function attachSignaling(server) {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  wss.on('connection', (ws, req) => {
    ws.origin = originFor(req);
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });
    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg && typeof msg.type === 'string') {
        handleMessage(ws, msg).catch((err) => console.error('signaling error:', err));
      }
    });
    ws.on('close', () => onClose(ws));
    ws.on('error', () => {});
  });
  return wss;
}

const httpServer = http.createServer(serveStatic);
const servers = [attachSignaling(httpServer)];
let httpsServer = null;
if (!HOSTED) {
  const { key, cert } = await loadCertificate();
  httpsServer = https.createServer({ key, cert }, serveStatic);
  servers.push(attachSignaling(httpsServer));
}

// Drop sockets that stopped answering pings (phones that went to sleep, etc.).
setInterval(() => {
  for (const wss of servers) {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 20_000).unref();

if (CF_TURN_KEY_ID && CF_TURN_KEY_TOKEN) {
  refreshCloudflareTurn();
  setInterval(refreshCloudflareTurn, CF_TURN_REFRESH_MS).unref();
} else {
  console.log(`ICE servers: ${describeIceServers(iceServers)}.`);
}

httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  if (HOSTED) {
    console.log(`Toss is running on port ${HTTP_PORT}${PUBLIC_URL ? ` (${PUBLIC_URL})` : ''}.`);
    return;
  }
  httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
    console.log('\n  Toss is running.\n');
    console.log(`  On this computer, open:  http://localhost:${HTTP_PORT}`);
    console.log(`  Other devices open:      ${PUBLIC_URL || LAN_ORIGIN}  (or scan the QR code)\n`);
    if (!PUBLIC_URL) {
      console.log('  Other devices warn about a self-signed certificate the first time. That is expected:');
      console.log("  it is this computer's own certificate. HTTPS is what lets phones use their motion sensor.\n");
    }
  });
});
