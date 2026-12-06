// Events (CustomEvent, read `detail`):
//   room       code / QR / link changed
//   peers      a device joined, left, connected or disconnected
//   status     the signaling connection changed (session.online)
//   no-room    the code we tried to join doesn't exist   { code }
//   incoming   a transfer from another device started     item
//   progress   bytes arrived for an incoming item         item
//   received   an incoming item is complete               item
//   failed     an incoming item was interrupted           item
//   items      the received list changed
//   outgoing   an outgoing transfer changed (progress, state)
//   delivered  the other device confirmed it has the item transfer

import { signalingSocket, deviceName, deviceKind, fileKind, uid, cleanName } from '/common.js';

const ROOM_KEY = 'toss-room';
const NAME_KEY = 'toss-name';
const ID_KEY = 'toss-id';
const CODE_RE = /^[A-Z2-9]{4}$/;
const MAX_FILE_BYTES = 4 * 1024 ** 3;

const READ_BLOCK = 1024 * 1024; // bytes read from a file at a time
const HIGH_WATER = 4 * 1024 * 1024; // pause sending above this much buffered data
const LOW_WATER = 1024 * 1024; // resume below this

// Data channel protocol (ordered, reliable), per transfer:
//   {"t":"start", id, name, mime, size, note}  → binary chunks →  {"t":"end", id}
//   receiver replies {"t":"ack", id} once it has the whole thing.
// A note is plain text sent the same way, with note: true.

function readStored(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStored(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

export class Session extends EventTarget {
  constructor() {
    super();
    const id = sessionStorage.getItem(ID_KEY) || uid();
    sessionStorage.setItem(ID_KEY, id);
    this.defaultName = deviceName();
    this.me = { id, name: cleanName(readStored(NAME_KEY)) || this.defaultName, kind: deviceKind() };

    this.code = null;
    this.url = '';
    this.qr = '';
    this.joinBase = '';
    this.iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    // ?relay=1 sends everything through TURN, to check that the relay works.
    this.relayOnly = new URLSearchParams(location.search).get('relay') === '1';
    this.online = false;

    /** @type {Map<string, Peer>} */
    this.peers = new Map();
    /** Received items, newest first. */
    this.received = [];
    /** Outgoing transfers, newest first. */
    this.outgoing = [];

    this.signaling = null;
    this.pending = null;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  /** Join the room in the URL, else the one this tab was in, else start a new one. */
  start() {
    let saved = null;
    try {
      saved = JSON.parse(sessionStorage.getItem(ROOM_KEY));
    } catch {}
    const urlCode = (location.pathname.match(/^\/s\/([A-Za-z0-9]{4})\/?$/)?.[1] || '').toUpperCase();
    if (CODE_RE.test(urlCode)) {
      // A code we were already in may be recreated if the server restarted; a new code must exist.
      this.open({ code: urlCode, create: saved?.code === urlCode, source: 'url' });
    } else if (saved?.code) {
      this.open({ code: saved.code, create: true, source: 'saved' });
    } else {
      this.open({ code: null, create: true, source: 'new' });
    }
  }

  join(code) {
    this.leaveRoom();
    this.open({ code: code.toUpperCase(), create: false, source: 'user' });
  }

  newRoom() {
    this.leaveRoom();
    sessionStorage.removeItem(ROOM_KEY);
    history.replaceState(null, '', '/');
    this.open({ code: null, create: true, source: 'new' });
  }

  leaveRoom() {
    for (const p of [...this.peers.values()]) this.removePeer(p);
    this.code = null;
    this.emit('peers');
  }

  open(target) {
    this.pending = target;
    this.signaling?.stop();
    this.signaling = signalingSocket({
      onOpen: () => this.hello(),
      onMessage: (m) => this.onServer(m),
      onStatus: (s) => {
        this.online = s === 'open';
        this.emit('status');
      },
    });
  }

  /** An empty name goes back to the device type ("iPhone", "Windows PC"). */
  setName(name) {
    const clean = cleanName(name) || this.defaultName;
    if (clean === this.me.name) return;
    this.me.name = clean;
    writeStored(NAME_KEY, clean === this.defaultName ? null : clean);
    this.signaling?.send({ type: 'rename', name: clean });
    this.emit('peers');
  }

  hello() {
    const { code, create } = this.pending;
    const hasLinks = [...this.peers.values()].filter((p) => p.isOpen()).map((p) => p.id);
    this.signaling.send({ type: 'hello', code: code || undefined, create, ...this.me, hasLinks });
  }

  onServer(m) {
    switch (m.type) {
      case 'welcome': {
        this.code = m.code;
        this.url = m.url;
        this.qr = m.qr;
        this.joinBase = m.joinBase;
        if (Array.isArray(m.iceServers)) this.iceServers = m.iceServers;
        // Any member may recreate the room after a server restart, so later hellos use create: true.
        this.pending = { code: m.code, create: true, source: 'session' };
        sessionStorage.setItem(ROOM_KEY, JSON.stringify({ code: m.code }));
        if (location.pathname !== `/s/${m.code}`) history.replaceState(null, '', `/s/${m.code}${location.search}`);

        const ids = new Set(m.members.map((x) => x.id));
        for (const p of [...this.peers.values()]) if (!ids.has(p.id) && !p.isOpen()) this.removePeer(p);
        for (const member of m.members) {
          const p = this.upsertPeer(member);
          p.online = true;
          if (!p.isOpen() && this.isOfferer(p.id)) this.connect(p);
        }
        this.emit('room');
        this.emit('peers');
        break;
      }
      case 'member-joined': {
        const p = this.upsertPeer(m);
        p.online = true;
        if (!(m.hasLink && p.isOpen())) {
          this.closeLink(p);
          if (this.isOfferer(p.id)) this.connect(p);
        }
        this.emit('peers');
        break;
      }
      case 'member-renamed': {
        const p = this.peers.get(m.id);
        if (p && typeof m.name === 'string') {
          p.name = m.name;
          this.emit('peers');
        }
        break;
      }
      case 'member-left': {
        const p = this.peers.get(m.id);
        if (p) {
          p.online = false;
          // Keep a working direct link: the other device may only have lost its WebSocket.
          if (!p.isOpen()) this.removePeer(p);
        }
        this.emit('peers');
        break;
      }
      case 'signal':
        this.onSignal(m.from, m.data);
        break;
      case 'relink': {
        const p = this.peers.get(m.from);
        if (p && this.isOfferer(p.id)) this.connect(p);
        break;
      }
      case 'error':
        if (m.reason === 'no-room') {
          if (this.pending?.source === 'saved') {
            this.open({ code: null, create: true, source: 'new' });
          } else {
            this.signaling.stop();
            this.emit('no-room', { code: this.pending?.code });
          }
        }
        break;
      default:
        break;
    }
  }

  upsertPeer({ id, name, kind }) {
    let p = this.peers.get(id);
    if (!p) {
      p = new Peer(id);
      this.peers.set(id, p);
    }
    if (name) p.name = name;
    if (kind) p.kind = kind;
    return p;
  }

  removePeer(p) {
    this.closeLink(p);
    for (const t of p.queue) {
      t.state = 'failed';
    }
    p.queue.length = 0;
    this.peers.delete(p.id);
    this.emit('outgoing');
  }

  rtcConfig() {
    return { iceServers: this.iceServers, iceTransportPolicy: this.relayOnly ? 'relay' : 'all' };
  }

  connectedPeers() {
    return [...this.peers.values()].filter((p) => p.isOpen());
  }

  /** Try again to reach devices in the room that we have no working link to. */
  retry() {
    for (const p of this.peers.values()) {
      if (p.isOpen() || !p.online || p.link?.state === 'connecting') continue;
      if (this.isOfferer(p.id)) this.connect(p);
      else this.signaling?.send({ type: 'relink', to: p.id });
    }
  }

  isOfferer(peerId) {
    return this.me.id < peerId;
  }

  connect(p, attempt = 0) {
    this.closeLink(p);
    const pc = new RTCPeerConnection(this.rtcConfig());
    const link = { pc, dc: null, state: 'connecting', chain: Promise.resolve(), attempt };
    p.link = link;
    this.wirePc(p, link);
    this.wireChannel(p, link, pc.createDataChannel('toss', { ordered: true }));
    link.chain = link.chain
      .then(async () => {
        await pc.setLocalDescription(await pc.createOffer());
        this.signal(p.id, { sdp: pc.localDescription.toJSON() });
      })
      .catch((err) => console.warn('offer failed', err));
    this.emit('peers');
  }

  onSignal(from, data) {
    if (!data) return;
    const p = this.peers.get(from) || this.upsertPeer({ id: from });
    if (data.sdp?.type === 'offer') {
      this.closeLink(p);
      const pc = new RTCPeerConnection(this.rtcConfig());
      p.link = { pc, dc: null, state: 'connecting', chain: Promise.resolve(), attempt: 0 };
      this.wirePc(p, p.link);
      this.emit('peers');
    }
    const link = p.link;
    if (!link) return;
    link.chain = link.chain
      .then(async () => {
        if (data.sdp) {
          await link.pc.setRemoteDescription(data.sdp);
          if (data.sdp.type === 'offer') {
            await link.pc.setLocalDescription(await link.pc.createAnswer());
            this.signal(from, { sdp: link.pc.localDescription.toJSON() });
          }
        } else if (data.candidate) {
          await link.pc.addIceCandidate(data.candidate);
        }
      })
      .catch((err) => console.warn('signal handling failed', err));
  }

  signal(to, data) {
    this.signaling?.send({ type: 'signal', to, data });
  }

  wirePc(p, link) {
    const { pc } = link;
    pc.onicecandidate = (e) => {
      if (e.candidate && p.link === link) this.signal(p.id, { candidate: e.candidate.toJSON() });
    };
    pc.ondatachannel = (e) => {
      if (p.link === link) this.wireChannel(p, link, e.channel);
    };
    pc.onconnectionstatechange = () => {
      if (p.link !== link || pc.connectionState !== 'failed') return;
      if (this.isOfferer(p.id) && link.attempt < 2) {
        this.connect(p, link.attempt + 1);
      } else {
        link.state = 'failed';
        this.emit('peers');
      }
    };
  }

  wireChannel(p, link, dc) {
    dc.binaryType = 'arraybuffer';
    link.dc = dc;
    dc.onopen = () => {
      if (p.link !== link) return;
      link.state = 'connected';
      this.emit('peers');
      this.pump(p);
    };
    dc.onclose = () => {
      if (p.link !== link) return;
      this.closeLink(p);
      if (!p.online) {
        this.removePeer(p);
      } else {
        // Still in the room, so try again shortly.
        setTimeout(() => {
          if (this.peers.get(p.id) !== p || p.link) return;
          if (this.isOfferer(p.id)) this.connect(p);
          else this.signaling?.send({ type: 'relink', to: p.id });
        }, 1000);
      }
      this.emit('peers');
    };
    dc.onmessage = (e) => this.onData(p, e.data);
    if (dc.readyState === 'open') dc.onopen();
  }

  closeLink(p) {
    const link = p.link;
    if (!link) return;
    p.link = null;
    this.failIncoming(p);
    for (const t of p.awaiting.values()) t.state = 'sent';
    p.awaiting.clear();
    try {
      link.pc.close();
    } catch {}
  }

  /**
   * Send files and/or notes to one or more devices.
   * @param {(File|Blob|{text: string})[]} payloads
   * @param {string[]} peerIds
   */
  send(payloads, peerIds) {
    const created = [];
    for (const payload of payloads) {
      const isNote = typeof payload?.text === 'string';
      const blob = isNote ? new Blob([payload.text], { type: 'text/plain;charset=utf-8' }) : payload;
      const name = isNote ? 'Note' : payload.name || 'file';
      for (const peerId of peerIds) {
        const p = this.peers.get(peerId);
        if (!p) continue;
        const t = {
          id: uid(),
          peerId,
          peerName: p.name,
          name,
          size: blob.size,
          mime: blob.type,
          note: isNote,
          text: isNote ? payload.text : null,
          blob,
          progress: 0,
          state: 'queued', // queued | sending | sent | delivered | failed
          time: new Date(),
        };
        p.queue.push(t);
        this.outgoing.unshift(t);
        created.push(t);
      }
    }
    this.emit('outgoing');
    for (const peerId of new Set(peerIds)) {
      const p = this.peers.get(peerId);
      if (p) this.pump(p);
    }
    return created;
  }

  async pump(p) {
    if (p.sending) return;
    p.sending = true;
    try {
      while (p.queue.length && p.isOpen()) {
        const t = p.queue[0];
        const dc = p.link.dc;
        t.state = 'sending';
        this.emit('outgoing', t);
        try {
          await this.sendOne(p, dc, t);
          p.queue.shift();
          t.state = 'sent';
          t.progress = 1;
          p.awaiting.set(t.id, t);
          this.emit('outgoing', t);
        } catch (err) {
          if (dc.readyState === 'open' && p.link?.dc === dc) {
            // Not a dropped connection: don't retry forever.
            console.error('send failed', err);
            p.queue.shift();
            t.state = 'failed';
            this.emit('outgoing', t);
          } else {
            // The link dropped: leave it queued; it is resent from the start on reconnect.
            t.state = 'queued';
            t.progress = 0;
            this.emit('outgoing', t);
          }
          break;
        }
      }
    } finally {
      p.sending = false;
    }
  }

  async sendOne(p, dc, t) {
    const max = p.link?.pc?.sctp?.maxMessageSize;
    const chunkSize = Math.min(Number.isFinite(max) && max > 0 ? max : 16 * 1024, 64 * 1024);
    const alive = () => dc.readyState === 'open' && p.link?.dc === dc;

    dc.send(JSON.stringify({ t: 'start', id: t.id, name: t.name, mime: t.mime, size: t.size, note: t.note }));
    let offset = 0;
    let lastEmit = 0;
    while (offset < t.size) {
      const block = await t.blob.slice(offset, offset + READ_BLOCK).arrayBuffer();
      for (let i = 0; i < block.byteLength; i += chunkSize) {
        if (dc.bufferedAmount > HIGH_WATER) await drained(dc);
        if (!alive()) throw new Error('channel closed');
        dc.send(block.slice(i, i + chunkSize));
      }
      offset += block.byteLength;
      t.progress = Math.max(0, offset - dc.bufferedAmount) / (t.size || 1);
      const now = performance.now();
      if (now - lastEmit > 80) {
        lastEmit = now;
        this.emit('outgoing', t);
      }
    }
    if (!alive()) throw new Error('channel closed');
    dc.send(JSON.stringify({ t: 'end', id: t.id }));
  }

  onData(p, data) {
    if (typeof data === 'string') {
      let m;
      try {
        m = JSON.parse(data);
      } catch {
        return;
      }
      if (m.t === 'start') this.startIncoming(p, m);
      else if (m.t === 'end') this.finishIncoming(p);
      else if (m.t === 'ack') this.onAck(p, m.id);
      return;
    }
    const inc = p.incoming;
    if (!inc || inc.skip) return;
    inc.received += data.byteLength ?? data.size ?? 0;
    if (inc.received > inc.size) {
      this.failIncoming(p);
      p.incoming = { skip: true };
      return;
    }
    inc.chunks.push(data);
    inc.item.progress = inc.size ? inc.received / inc.size : 1;
    this.emit('progress', inc.item);
  }

  startIncoming(p, m) {
    if (p.incoming && !p.incoming.skip) this.failIncoming(p);
    const size = Number(m.size);
    if (!Number.isFinite(size) || size < 0 || size > MAX_FILE_BYTES) {
      p.incoming = { skip: true };
      return;
    }
    const id = String(m.id).slice(0, 64);
    // A transfer interrupted earlier and now resent replaces its failed placeholder.
    const prior = this.received.findIndex((x) => x.id === id && x.from === p.id);
    if (prior >= 0) this.received.splice(prior, 1);

    const name = cleanFileName(m.name);
    const mime = typeof m.mime === 'string' && /^[\w.+-]+\/[\w.+-]+(;.*)?$/.test(m.mime) ? m.mime : '';
    const item = {
      id,
      from: p.id,
      fromName: p.name,
      fromKind: p.kind,
      name: m.note ? 'Note' : name,
      mime,
      size,
      kind: m.note ? 'text' : fileKind(mime, name),
      note: Boolean(m.note),
      status: 'receiving', // receiving | done | failed
      progress: 0,
      blob: null,
      url: null,
      text: null,
      time: new Date(),
    };
    this.received.unshift(item);
    p.incoming = { item, chunks: [], received: 0, size };
    this.emit('incoming', item);
    this.emit('items');
  }

  async finishIncoming(p) {
    const inc = p.incoming;
    p.incoming = null;
    if (!inc || inc.skip) return;
    const { item } = inc;
    if (inc.received !== inc.size) {
      item.status = 'failed';
      this.emit('failed', item);
      this.emit('items');
      return;
    }
    item.blob = new Blob(inc.chunks, { type: item.mime || 'application/octet-stream' });
    item.url = URL.createObjectURL(item.blob);
    if (item.note) {
      item.text = await item.blob.text();
      item.name = item.text.split('\n')[0].trim().slice(0, 60) || 'Note';
    }
    item.progress = 1;
    item.status = 'done';
    item.time = new Date();
    if (p.isOpen()) p.link.dc.send(JSON.stringify({ t: 'ack', id: item.id }));
    this.emit('received', item);
    this.emit('items');
  }

  failIncoming(p) {
    const inc = p.incoming;
    p.incoming = null;
    if (!inc || inc.skip) return;
    inc.item.status = 'failed';
    this.emit('failed', inc.item);
    this.emit('items');
  }

  onAck(p, id) {
    const t = p.awaiting.get(id);
    if (!t) return;
    p.awaiting.delete(id);
    t.state = 'delivered';
    this.emit('outgoing', t);
    this.emit('delivered', t);
  }

  removeItem(item) {
    const i = this.received.indexOf(item);
    if (i < 0) return;
    this.received.splice(i, 1);
    if (item.url) setTimeout(() => URL.revokeObjectURL(item.url), 2000);
    this.emit('items');
  }

  clearReceived() {
    for (const item of this.received.filter((x) => x.status !== 'receiving')) this.removeItem(item);
  }
}

class Peer {
  constructor(id) {
    this.id = id;
    this.name = 'Device';
    this.kind = 'computer';
    this.online = false;
    this.link = null;
    this.queue = [];
    this.sending = false;
    this.incoming = null;
    this.awaiting = new Map();
  }

  isOpen() {
    return this.link?.dc?.readyState === 'open';
  }

  /** connecting | connected | failed */
  get state() {
    if (this.isOpen()) return 'connected';
    if (this.link?.state === 'failed') return 'failed';
    return 'connecting';
  }
}

function drained(dc) {
  return new Promise((resolve) => {
    dc.bufferedAmountLowThreshold = LOW_WATER;
    const done = () => {
      clearInterval(timer);
      dc.removeEventListener('bufferedamountlow', done);
      dc.removeEventListener('close', done);
      resolve();
    };
    // Polling backs up the event, which some browsers fire unreliably.
    const timer = setInterval(() => {
      if (dc.bufferedAmount <= LOW_WATER || dc.readyState !== 'open') done();
    }, 50);
    dc.addEventListener('bufferedamountlow', done);
    dc.addEventListener('close', done);
  });
}

function cleanFileName(name) {
  const s = typeof name === 'string' ? name.replace(/[\u0000-\u001f\\/:*?"<>|]/g, '_').trim().slice(0, 140) : '';
  return s || 'file';
}
