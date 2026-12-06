export const $ = (sel, root = document) => root.querySelector(sel);

export function wsUrl() {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
}

export function uid() {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1000) return `${n} bytes`;
  if (n < 1000 ** 2) return `${Math.round(n / 1000)} KB`;
  if (n < 1000 ** 3) return `${(n / 1000 ** 2).toFixed(n < 10 * 1000 ** 2 ? 1 : 0)} MB`;
  return `${(n / 1000 ** 3).toFixed(1)} GB`;
}

export const timeFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });

export function deviceKind() {
  const ua = navigator.userAgent;
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'tablet';
  if (/Android/.test(ua) && !/Mobile/.test(ua)) return 'tablet';
  if (/iPhone|iPod|Android|Mobi/.test(ua)) return 'phone';
  return 'computer';
}

export const MAX_NAME_LENGTH = 40;

export function cleanName(name) {
  return String(name ?? '')
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
    .slice(0, MAX_NAME_LENGTH);
}

export function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'iPad';
  if (/Android/.test(ua)) {
    const model = ua.match(/Android [\d.]+; ([^;)]+)/)?.[1]?.trim();
    // Chrome's reduced user agent reports the model as "K".
    if (model && model !== 'K' && model.length <= 24) return model.replace(/\s*Build\/.*$/, '');
    return /Mobile/.test(ua) ? 'Android phone' : 'Android tablet';
  }
  if (/Macintosh/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return 'Windows PC';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Linux/.test(ua)) return 'Linux PC';
  return 'Computer';
}

export function deviceIcon(kind) {
  return kind === 'phone' ? 'i-phone' : kind === 'tablet' ? 'i-tablet' : 'i-laptop';
}

/** Broad type of a file, used to pick a preview and an icon. */
export function fileKind(mime = '', name = '') {
  const ext = name.split('.').pop()?.toLowerCase() || '';
  if (mime.startsWith('image/') || /^(jpe?g|png|gif|webp|avif|heic|heif|bmp|svg)$/.test(ext)) return 'image';
  if (mime.startsWith('video/') || /^(mp4|mov|m4v|webm|mkv|avi)$/.test(ext)) return 'video';
  if (mime.startsWith('audio/') || /^(mp3|m4a|aac|wav|flac|ogg|opus)$/.test(ext)) return 'audio';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf';
  if (/^(zip|rar|7z|tar|gz|tgz|bz2|xz)$/.test(ext) || /zip|compressed|x-tar|x-7z/.test(mime)) return 'archive';
  if (mime.startsWith('text/') || /json|xml|javascript/.test(mime) || /^(txt|md|csv|json|log|xml|yml|yaml|js|ts|css|html|py)$/.test(ext)) {
    return 'textfile';
  }
  return 'file';
}

export function kindIcon(kind) {
  return (
    {
      image: 'i-photo',
      video: 'i-film',
      audio: 'i-music',
      pdf: 'i-doc-text',
      archive: 'i-archive',
      textfile: 'i-doc-text',
      text: 'i-note',
    }[kind] || 'i-doc'
  );
}

export function kindLabel(kind, name = '') {
  const ext = name.includes('.') ? name.split('.').pop().toUpperCase() : '';
  return (
    {
      image: ext ? `${ext} image` : 'Image',
      video: ext ? `${ext} video` : 'Video',
      audio: ext ? `${ext} audio` : 'Audio',
      pdf: 'PDF document',
      archive: ext ? `${ext} archive` : 'Archive',
      textfile: ext ? `${ext} file` : 'Text file',
      text: 'Note',
    }[kind] || (ext ? `${ext} file` : 'File')
  );
}

export function icon(name, cls = '') {
  return `<svg class="i ${cls}" aria-hidden="true"><use href="/icons.svg#${name}"/></svg>`;
}

/** Create an element from an HTML string (trusted templates only; set user text with textContent). */
export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

/** A WebSocket that reconnects with backoff. `onOpen` runs on every (re)connection. */
export function signalingSocket({ onOpen, onMessage, onStatus }) {
  let ws = null;
  let delay = 500;
  let stopped = false;
  let retryTimer = null;

  function connect() {
    clearTimeout(retryTimer);
    onStatus?.('connecting');
    ws = new WebSocket(wsUrl());
    ws.onopen = () => {
      delay = 500;
      onStatus?.('open');
      onOpen?.();
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      onMessage(msg);
    };
    ws.onclose = () => {
      if (stopped) return;
      onStatus?.('closed');
      retryTimer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 8000);
    };
  }

  connect();

  return {
    send(msg) {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      ws?.close();
    },
    reconnectNow() {
      if (stopped) return;
      if (ws && ws.readyState !== WebSocket.OPEN && ws.readyState !== WebSocket.CONNECTING) {
        delay = 500;
        connect();
      }
    },
  };
}
