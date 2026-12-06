import { h, icon, kindIcon, kindLabel, formatBytes } from '/common.js';

const RING = `<svg class="ring" viewBox="0 0 24 24"><circle class="track" cx="12" cy="12" r="10"/><circle class="bar" cx="12" cy="12" r="10"/></svg>`;

function ext(name) {
  return name.includes('.') ? name.split('.').pop().slice(0, 5).toUpperCase() : '';
}

function glyph(item, extra = '') {
  const el = h(`<div class="glyph stack">${icon(kindIcon(item.kind))}<span class="ext"></span>${extra}</div>`);
  el.querySelector('.ext').textContent = item.kind === 'text' ? '' : ext(item.name);
  return el;
}

/** Square thumbnail content for a grid tile or list row. */
export function thumb(item) {
  if (item.status === 'receiving') {
    const el = glyph(item);
    el.querySelector('.ext').replaceWith(h(RING));
    el.dataset.progress = '';
    return el;
  }
  if (item.status === 'failed') {
    const el = h(`<div class="glyph stack">${icon('i-alert')}<span class="ext">Failed</span></div>`);
    el.style.color = 'var(--red)';
    return el;
  }
  if (item.kind === 'image') {
    const img = h('<img alt="" decoding="async" draggable="false">');
    img.src = item.url;
    img.addEventListener('error', () => img.replaceWith(glyph(item)), { once: true });
    return img;
  }
  if (item.kind === 'video') {
    const wrap = h(`<div class="video-thumb"><video muted playsinline preload="metadata"></video><span class="play">${icon('i-play')}</span></div>`);
    const video = wrap.querySelector('video');
    video.src = `${item.url}#t=0.1`;
    video.addEventListener('error', () => wrap.replaceWith(glyph(item)), { once: true });
    return wrap;
  }
  if (item.kind === 'text') {
    const el = h('<div class="note-preview"></div>');
    el.textContent = item.text;
    return el;
  }
  return glyph(item);
}

/** Update a receiving thumbnail's progress ring in place. */
export function paintProgress(container, item) {
  container?.querySelector('.ring')?.style.setProperty('--p', item.progress.toFixed(3));
}

/**
 * Full-size preview of an item.
 * @param {{inlinePdf?: boolean, onDownload?: Function}} options
 */
export function viewer(item, { inlinePdf = true } = {}) {
  switch (item.kind) {
    case 'image': {
      const img = h('<img class="view-media" alt="">');
      img.src = item.url;
      img.alt = item.name;
      img.addEventListener('error', () => img.replaceWith(fileCard(item)), { once: true });
      return img;
    }
    case 'video': {
      const v = h('<video class="view-media" controls autoplay playsinline></video>');
      v.src = item.url;
      v.addEventListener('error', () => v.replaceWith(fileCard(item)), { once: true });
      return v;
    }
    case 'audio': {
      const card = fileCard(item, false);
      const a = h('<audio controls autoplay></audio>');
      a.src = item.url;
      card.append(a);
      return card;
    }
    case 'pdf':
      if (inlinePdf) {
        const f = h('<iframe class="view-doc" title="PDF preview"></iframe>');
        f.src = item.url;
        return f;
      }
      return fileCard(item);
    case 'textfile': {
      const pre = h('<pre class="view-text">Loading…</pre>');
      item.blob
        .slice(0, 512 * 1024)
        .text()
        .then((t) => {
          pre.textContent = t + (item.size > 512 * 1024 ? '\n\n…' : '');
        });
      return pre;
    }
    case 'text':
      return noteView(item.text);
    default:
      return fileCard(item);
  }
}

function fileCard(item, withHint = true) {
  const card = h(`<div class="view-file"><div class="view-file-icon">${icon(kindIcon(item.kind))}</div><div class="view-file-name"></div><div class="view-file-sub"></div></div>`);
  card.querySelector('.view-file-name').textContent = item.name;
  card.querySelector('.view-file-sub').textContent = `${kindLabel(item.kind, item.name)} · ${formatBytes(item.size)}`;
  if (withHint) card.append(h(`<p class="view-file-hint">No preview available. Save it to open it.</p>`));
  return card;
}

/** A note, with any links made clickable. */
function noteView(text) {
  const el = h('<div class="view-note"></div>');
  const urlRe = /\bhttps?:\/\/[^\s<>"']+/g;
  let last = 0;
  for (const m of text.matchAll(urlRe)) {
    el.append(text.slice(last, m.index));
    const a = document.createElement('a');
    a.href = m[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = m[0];
    el.append(a);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last));
  return el;
}

export function download(item) {
  const a = document.createElement('a');
  a.href = item.url;
  a.download = item.kind === 'text' ? 'Note.txt' : item.name;
  document.body.append(a);
  a.click();
  a.remove();
}

export function canShare(item) {
  if (!navigator.share) return false;
  if (item.kind === 'text') return true;
  try {
    return navigator.canShare?.({ files: [asFile(item)] }) ?? false;
  } catch {
    return false;
  }
}

export async function share(item) {
  try {
    if (item.kind === 'text') await navigator.share({ text: item.text });
    else await navigator.share({ files: [asFile(item)], title: item.name });
    return true;
  } catch (err) {
    if (err?.name === 'AbortError') return true; // user closed the share sheet
    return false;
  }
}

function asFile(item) {
  item.file ||= new File([item.blob], item.name, { type: item.mime || item.blob.type });
  return item.file;
}

export function canCopy(item) {
  return item.status === 'done' && (item.kind === 'text' || item.kind === 'image') && Boolean(navigator.clipboard);
}

export async function copy(item) {
  if (item.kind === 'text') {
    await navigator.clipboard.writeText(item.text);
    return;
  }
  let blob = item.blob;
  if (blob.type !== 'image/png') {
    // The clipboard only reliably takes PNG, so re-encode.
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}
