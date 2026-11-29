/* Cascade Browser client — renders the streamed Chromium session and forwards
 * mouse, wheel, keyboard and pointer-lock movement to the server. */

const $ = (id) => document.getElementById(id);
const canvas = $('cb-canvas');
const ctx = canvas.getContext('2d', { alpha: false });
const stage = $('cb-stage');
const urlInput = $('cb-url');
const addressBar = $('cb-address');
const statusEl = $('cb-status');
const overlay = $('cb-overlay');
const cursor = $('cb-cursor');
const backBtn = document.querySelector('[data-cb="back"]');
const forwardBtn = document.querySelector('[data-cb="forward"]');
const lockBtn = $('cb-lock');
const tabList = $('cb-tablist');
const newTabBtn = $('cb-newtab');
const bookmarkBar = $('cb-bookmarks');
const starBtn = $('cb-star');
const audioBtn = $('cb-audio');
const downloadsBtn = $('cb-downloads');
const downloadsPanel = $('cb-downloads-panel');
const downloadsBadge = $('cb-downloads-badge');
const findBar = $('cb-find');
const findInput = $('cb-find-input');
const findCount = $('cb-find-count');
const uploadBar = $('cb-upload');
const uploadName = $('cb-upload-name');
const uploadInput = $('cb-upload-input');

let socket = null;
let token = '';
let frame = { width: 1280, height: 800 };
let connected = false;
let decoding = false;
let queued = null;
let reconnectTimer = 0;
let attempts = 0;
let closedOnPurpose = false;
let locked = false;
let heldButtons = 0;
let resizeTimer = 0;
let lastViewport = { width: 0, height: 0 };
let toastTimer = 0;
let tabs = [];
let bookmarks = [];
let currentUrl = '';
let pendingMove = null;
let moveFrame = 0;
let audioInfo = null;
let audioCtx = null;
let audioNode = null;
let audioGain = null;
let audioBytes = 0;
let audioMuted = localStorage.getItem('cb-audio-muted') !== '0';
let audioHinted = false;

const AUDIO_WORKLET = `
class CascadePcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.index = 0;
    this.port.onmessage = (event) => {
      const chunk = event.data;
      if (!chunk || !chunk.left) return;
      this.queue.push(chunk);
      if (this.queue.length > 60) this.queue.shift();
    };
  }
  process(inputs, outputs) {
    const channels = outputs[0];
    const frames = channels[0] ? channels[0].length : 128;
    for (let i = 0; i < frames; i += 1) {
      let left = 0;
      let right = 0;
      if (this.queue.length) {
        const chunk = this.queue[0];
        left = chunk.left[this.index] || 0;
        right = chunk.right ? chunk.right[this.index] || 0 : left;
        this.index += 1;
        if (this.index >= chunk.left.length) {
          this.queue.shift();
          this.index = 0;
        }
      }
      channels[0][i] = left;
      if (channels[1]) channels[1][i] = right;
    }
    return true;
  }
}
registerProcessor('cascade-pcm', CascadePcm);
`;

const setStatus = (text) => { if (statusEl) statusEl.textContent = text; };

function toast(message) {
  let host = $('cb-toast');
  if (!host) {
    host = document.createElement('div');
    host.id = 'cb-toast';
    host.className = 'cb-toast';
    document.body.append(host);
  }
  host.textContent = message;
  host.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => host.classList.remove('on'), 3200);
}

function showOverlay(message, retry = false) {
  if (!overlay) return;
  overlay.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'cb-overlay-box';
  const text = document.createElement('p');
  text.textContent = message;
  box.append(text);
  if (retry) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cb-button';
    button.textContent = 'Try again';
    button.addEventListener('click', () => connect());
    box.append(button);
  }
  overlay.append(box);
  overlay.hidden = false;
}

function hideOverlay() {
  if (overlay) overlay.hidden = true;
}

const modifiers = (event) => ({
  alt: event.altKey, ctrl: event.ctrlKey, meta: event.metaKey, shift: event.shiftKey,
});

function send(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(message));
  return true;
}

/* ------------------------------------------------------------------ frames */

function drawBitmap(bitmap) {
  if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    frame = { width: bitmap.width, height: bitmap.height };
    fitCanvas();
  }
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
}

async function drawFrame(data, width, height) {
  if (decoding) {
    queued = { data, width, height };
    return;
  }
  decoding = true;
  try {
    const bytes = Uint8Array.from(atob(data), (ch) => ch.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    drawBitmap(bitmap);
    if (width && height) frame = { width, height };
    /* Layout may have settled after the socket opened; converging on every
       frame is cheap because sendViewport ignores unchanged sizes. */
    fitCanvas();
    sendViewport();
  } catch {
    /* a truncated frame is simply skipped */
  } finally {
    decoding = false;
    if (queued) {
      const next = queued;
      queued = null;
      drawFrame(next.data, next.width, next.height);
    }
  }
}

function fitCanvas() {
  /* The canvas keeps the stream's pixel size; CSS letterboxes it in the stage
     so the remote page is never stretched away from its own aspect ratio. */
  const box = stage.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const aspect = frame.width && frame.height ? frame.width / frame.height : 16 / 10;
  let width = box.width;
  let height = width / aspect;
  if (height > box.height) {
    height = box.height;
    width = height * aspect;
  }
  canvas.style.width = `${Math.floor(width)}px`;
  canvas.style.height = `${Math.floor(height)}px`;
}

function sendViewport() {
  const box = stage.getBoundingClientRect();
  if (!box.width || !box.height) return;
  /* A fresh socket always starts from the server's default viewport, so the
     cached size must not suppress the first resize after a reconnect. */
  if (!socket || socket.readyState !== WebSocket.OPEN) return;
  const width = Math.round(box.width);
  const height = Math.round(box.height);
  if (Math.abs(width - lastViewport.width) < 8 && Math.abs(height - lastViewport.height) < 8) return;
  lastViewport = { width, height };
  send({ type: 'resize', width, height });
}

/* The stage is often still unmeasured when the socket opens, and a static page
   paints no frames to retry from, so re-sync after layout has settled. */
function syncViewport() {
  sendViewport();
  requestAnimationFrame(sendViewport);
  setTimeout(sendViewport, 250);
  setTimeout(sendViewport, 1200);
}

/* ------------------------------------------------------------------- input */

function remotePoint(event) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return { x: 0, y: 0 };
  return {
    x: Math.max(0, Math.min(frame.width - 1, ((event.clientX - rect.left) / rect.width) * frame.width)),
    y: Math.max(0, Math.min(frame.height - 1, ((event.clientY - rect.top) / rect.height) * frame.height)),
  };
}

function buttonName(button) {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

function pressRemote(button, down, event) {
  if (locked) {
    send({
      type: 'mouse', action: down ? 'down' : 'up', x: frame.width / 2, y: frame.height / 2,
      button, buttons: heldButtons, modifiers: modifiers(event),
    });
    return;
  }
  const point = remotePoint(event);
  send({
    type: 'mouse', action: down ? 'down' : 'up', x: point.x, y: point.y,
    button, buttons: heldButtons, modifiers: modifiers(event),
  });
}

stage.addEventListener('pointerdown', (event) => {
  if (event.button > 2) return;
  event.preventDefault();
  stage.focus({ preventScroll: true });
  const name = buttonName(event.button);
  const bit = name === 'left' ? 1 : name === 'middle' ? 4 : 2;
  heldButtons |= bit;
  try { canvas.setPointerCapture(event.pointerId); } catch { /* not all pointers support capture */ }
  cursor.hidden = true;
  pressRemote(name, true, event);
});

/* One move per painted frame keeps motion smooth without flooding the socket;
   challenge widgets (sliders, "verify you are human" boxes) need the full path
   of the pointer, not just the final position. */
function queueMove(payload) {
  pendingMove = payload;
  if (moveFrame) return;
  moveFrame = requestAnimationFrame(() => {
    moveFrame = 0;
    const next = pendingMove;
    pendingMove = null;
    if (next) send({ type: 'mouse', action: 'move', ...next });
  });
}

stage.addEventListener('pointermove', (event) => {
  if (locked) {
    send({ type: 'move-relative', dx: event.movementX || 0, dy: event.movementY || 0 });
    return;
  }
  const point = remotePoint(event);
  queueMove({
    x: point.x,
    y: point.y,
    buttons: event.pointerType === 'mouse' && !event.buttons ? 0 : heldButtons,
    modifiers: modifiers(event),
  });
});

function releasePointer(event) {
  const name = buttonName(event.button ?? 0);
  const bit = name === 'left' ? 1 : name === 'middle' ? 4 : 2;
  heldButtons &= ~bit;
  pressRemote(name, false, event);
  try { canvas.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
}

stage.addEventListener('pointerup', (event) => {
  if (event.button > 2) return;
  event.preventDefault();
  releasePointer(event);
});
stage.addEventListener('pointercancel', (event) => { releasePointer(event); });
stage.addEventListener('contextmenu', (event) => event.preventDefault());

stage.addEventListener('wheel', (event) => {
  event.preventDefault();
  const point = remotePoint(event);
  send({
    type: 'wheel', x: point.x, y: point.y,
    deltaX: event.deltaX, deltaY: event.deltaY, modifiers: modifiers(event),
  });
}, { passive: false });

const IGNORED_KEYS = new Set(['F5', 'F11', 'F12']);
const BLOCKED_COMBOS = new Set(['r', 'w', 't', 'n', 'l', 'p', 's', 'o', 'h', 'j', 'f']);

function forwardable(event) {
  if (event.target === urlInput || event.target.closest?.('.cb-toolbar')) return false;
  if (IGNORED_KEYS.has(event.key)) return false;
  return true;
}

document.addEventListener('keydown', (event) => {
  if (!forwardable(event)) return;
  if (!connected) return;
  if (event.ctrlKey || event.metaKey) {
    /* Leave browser-level chrome shortcuts (new tab, reload of Cascade itself)
       alone, but forward editing and page shortcuts to the remote tab. */
    const key = event.key.toLowerCase();
    if (BLOCKED_COMBOS.has(key) && !event.shiftKey) return;
  }
  if (!locked && event.key === 'Escape') return;
  if (event.altKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) return;
  event.preventDefault();
  const printable = event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey;
  send({
    type: 'key', action: 'down', key: event.key, code: event.code,
    keyCode: event.keyCode || 0, text: printable ? event.key : '',
    modifiers: modifiers(event), repeat: event.repeat,
  });
});

document.addEventListener('keyup', (event) => {
  if (!forwardable(event)) return;
  if (!connected) return;
  send({
    type: 'key', action: 'up', key: event.key, code: event.code,
    keyCode: event.keyCode || 0, modifiers: modifiers(event),
  });
});

stage.addEventListener('paste', (event) => {
  const text = event.clipboardData?.getData('text');
  if (!text) return;
  event.preventDefault();
  send({ type: 'text', text });
});

/* ---------------------------------------------------------------- tabs */

function paintIcons(root) {
  try {
    window.cascadePaintIcons?.(root);
  } catch {
    /* icons are decorative */
  }
}

function tabLabel(tab) {
  if (tab.title) return tab.title;
  if (!tab.url || tab.url === 'about:blank') return 'New tab';
  try {
    return new URL(tab.url).hostname || tab.url;
  } catch {
    return tab.url;
  }
}

function renderTabs(next) {
  tabs = Array.isArray(next) ? next : tabs;
  if (!tabList) return;
  tabList.innerHTML = '';
  for (const tab of tabs) {
    const item = document.createElement('div');
    item.className = `cb-tab${tab.active ? ' active' : ''}`;
    item.dataset.tab = tab.id;
    item.setAttribute('role', 'tab');
    item.setAttribute('aria-selected', tab.active ? 'true' : 'false');
    item.tabIndex = 0;
    item.title = tab.url || 'New tab';

    const icon = document.createElement('i');
    icon.dataset.lucide = 'globe';
    const label = document.createElement('span');
    label.className = 'cb-tab-title';
    label.textContent = tabLabel(tab);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cb-tab-close';
    close.title = 'Close tab';
    close.setAttribute('aria-label', `Close ${tabLabel(tab)}`);
    close.innerHTML = '<i data-lucide="x"></i>';
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      send({ type: 'tab-close', id: tab.id });
    });

    item.append(icon, label, close);
    item.addEventListener('click', () => send({ type: 'tab-activate', id: tab.id }));
    item.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      send({ type: 'tab-activate', id: tab.id });
    });
    tabList.append(item);
  }
  paintIcons(tabList);
}

newTabBtn?.addEventListener('click', () => send({ type: 'tab-new' }));

/* ------------------------------------------------------------- bookmarks */

function updateStar() {
  const saved = currentUrl && currentUrl !== 'about:blank'
    && bookmarks.some((mark) => mark.url === currentUrl);
  starBtn?.classList.toggle('on', Boolean(saved));
  if (starBtn) starBtn.title = saved ? 'Remove bookmark' : 'Bookmark this page';
}

function renderBookmarks() {
  if (!bookmarkBar) return;
  bookmarkBar.innerHTML = '';
  bookmarkBar.hidden = bookmarks.length === 0;
  for (const mark of bookmarks) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'cb-bookmark';
    item.title = mark.url;
    item.innerHTML = '<i data-lucide="bookmark"></i>';
    const label = document.createElement('span');
    label.className = 'cb-bookmark-label';
    label.textContent = mark.title || mark.url;
    const remove = document.createElement('span');
    remove.className = 'cb-bookmark-remove';
    remove.title = 'Remove bookmark';
    remove.innerHTML = '<i data-lucide="x"></i>';
    remove.addEventListener('click', (event) => {
      event.stopPropagation();
      removeBookmark(mark.id);
    });
    item.append(label, remove);
    item.addEventListener('click', () => send({ type: 'navigate', url: mark.url }));
    bookmarkBar.append(item);
  }
  paintIcons(bookmarkBar);
  updateStar();
}

async function loadBookmarks() {
  try {
    const response = await fetch('/api/browser/bookmarks', { credentials: 'same-origin' });
    if (!response.ok) return;
    bookmarks = (await response.json()).bookmarks || [];
    renderBookmarks();
  } catch {
    /* the browser still works without the bar */
  }
}

async function removeBookmark(id) {
  try {
    const response = await fetch(`/api/browser/bookmarks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
    });
    if (!response.ok) return;
    bookmarks = (await response.json()).bookmarks || [];
    renderBookmarks();
  } catch {
    toast('Could not update bookmarks.');
  }
}

async function toggleBookmark() {
  if (!currentUrl || currentUrl === 'about:blank') {
    toast('Open a page first.');
    return;
  }
  const existing = bookmarks.find((mark) => mark.url === currentUrl);
  if (existing) {
    await removeBookmark(existing.id);
    toast('Bookmark removed');
    return;
  }
  const active = tabs.find((tab) => tab.active);
  try {
    const response = await fetch('/api/browser/bookmarks', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: currentUrl, title: active?.title || '' }),
    });
    if (!response.ok) {
      toast('This page cannot be bookmarked.');
      return;
    }
    bookmarks = (await response.json()).bookmarks || [];
    renderBookmarks();
    toast('Bookmarked');
  } catch {
    toast('Could not save the bookmark.');
  }
}

starBtn?.addEventListener('click', toggleBookmark);

/* ------------------------------------------------------------------ find */

function openFind() {
  if (!findBar) return;
  findBar.hidden = false;
  findInput?.focus();
  findInput?.select();
}

function closeFind() {
  if (!findBar || findBar.hidden) return;
  findBar.hidden = true;
  if (findCount) findCount.textContent = '';
  send({ type: 'find-clear' });
  stage.focus({ preventScroll: true });
}

function runFind(backwards) {
  const text = findInput?.value.trim() || '';
  if (!text) {
    if (findCount) findCount.textContent = '';
    return;
  }
  send({ type: 'find', text, backwards: Boolean(backwards) });
}

findBar?.addEventListener('submit', (event) => {
  event.preventDefault();
  runFind(false);
});
findInput?.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeFind();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    runFind(event.shiftKey);
  }
});
$('cb-find-next')?.addEventListener('click', () => runFind(false));
$('cb-find-prev')?.addEventListener('click', () => runFind(true));
$('cb-find-close')?.addEventListener('click', closeFind);
document.querySelector('[data-cb="find"]')?.addEventListener('click', openFind);

/* ------------------------------------------------------------- downloads */

let downloads = [];

function formatSize(bytes) {
  const size = Number(bytes) || 0;
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function renderDownloads() {
  if (downloadsBadge) {
    downloadsBadge.hidden = downloads.length === 0;
    downloadsBadge.textContent = downloads.length > 9 ? '9+' : String(downloads.length);
  }
  if (!downloadsPanel) return;
  downloadsPanel.innerHTML = '';
  if (!downloads.length) {
    const empty = document.createElement('p');
    empty.className = 'cb-downloads-empty';
    empty.textContent = 'No downloads yet. Files a page downloads can be saved from here.';
    downloadsPanel.append(empty);
    return;
  }
  for (const entry of downloads) {
    const row = document.createElement('a');
    row.className = 'cb-download';
    row.href = entry.url || `/api/browser/downloads/${encodeURIComponent(entry.name)}`;
    row.download = entry.name;
    row.title = `Save ${entry.name}`;
    row.innerHTML = '<i data-lucide="file-down"></i>';
    const label = document.createElement('span');
    label.className = 'cb-download-name';
    label.textContent = entry.name;
    const meta = document.createElement('span');
    meta.className = 'cb-download-meta';
    meta.textContent = formatSize(entry.size);
    row.append(label, meta);
    downloadsPanel.append(row);
  }
  paintIcons(downloadsPanel);
}

async function loadDownloads() {
  try {
    const response = await fetch('/api/browser/downloads', { credentials: 'same-origin' });
    if (!response.ok) return;
    downloads = (await response.json()).downloads || [];
    renderDownloads();
  } catch {
    /* the tray simply stays empty */
  }
}

downloadsBtn?.addEventListener('click', async (event) => {
  event.stopPropagation();
  if (!downloadsPanel) return;
  const open = downloadsPanel.hidden;
  downloadsPanel.hidden = !open;
  if (open) await loadDownloads();
});
downloadsPanel?.addEventListener('click', (event) => event.stopPropagation());
document.addEventListener('click', () => {
  if (downloadsPanel && !downloadsPanel.hidden) downloadsPanel.hidden = true;
});

/* --------------------------------------------------------------- uploads */

let uploadRequest = null;

function requestUpload(message) {
  uploadRequest = message;
  if (uploadBar) {
    uploadBar.hidden = false;
    if (uploadName) {
      let host = '';
      try { host = message.url && message.url !== 'about:blank' ? new URL(message.url).hostname : ''; } catch { host = ''; }
      uploadName.textContent = host ? `This page wants a file from ${host}` : 'This page wants a file';
    }
  }
  if (uploadInput) {
    uploadInput.multiple = Boolean(message.multiple);
    uploadInput.value = '';
  } else {
    toast('The page asked for a file, but this browser cannot open a picker.');
  }
}

/* The picker needs a real click, so the prompt bar carries the button. */
$('cb-upload-pick')?.addEventListener('click', () => uploadInput?.click());

function clearUploadBar() {
  if (uploadBar) uploadBar.hidden = true;
  if (uploadInput) uploadInput.value = '';
  uploadRequest = null;
}

uploadInput?.addEventListener('change', async () => {
  const request = uploadRequest;
  const files = [...(uploadInput.files || [])];
  clearUploadBar();
  if (!request || !files.length) return;
  const form = new FormData();
  form.append('uploadId', request.id);
  for (const file of files) form.append('files', file, file.name);
  try {
    const response = await fetch('/api/browser/uploads', {
      method: 'POST', credentials: 'same-origin', body: form,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.error || 'The page could not take that file.');
      return;
    }
    const sent = Array.isArray(data.names) ? data.names : files.map((file) => file.name);
    toast(`Sent ${sent.join(', ')} to the page`);
  } catch {
    toast('Upload failed.');
  }
});

$('cb-upload-cancel')?.addEventListener('click', async () => {
  const request = uploadRequest;
  clearUploadBar();
  if (!request) return;
  try {
    await fetch('/api/browser/uploads/cancel', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: request.id }),
    });
  } catch {
    /* the server also expires unanswered prompts */
  }
});

/* ---------------------------------------------------------------- proxy */

const proxyPanel = $('cb-proxy-panel');
const proxyToggle = $('cb-proxy');
const proxyBadge = $('cb-proxy-badge');
const proxyForm = $('cb-proxy-form');
const proxyUrl = $('cb-proxy-url');
const proxyUser = $('cb-proxy-user');
const proxyPass = $('cb-proxy-pass');
const proxyBypass = $('cb-proxy-bypass');
let proxyState = null;

function renderProxy(state) {
  proxyState = state || null;
  const server = proxyState?.server || '';
  if (proxyBadge) {
    proxyBadge.hidden = !server;
    proxyBadge.textContent = server ? `via ${server.replace(/^[a-z0-9+.-]+:\/\//i, '')}` : '';
  }
  proxyToggle?.classList.toggle('on', Boolean(server));
  if (proxyUrl && document.activeElement !== proxyUrl) proxyUrl.value = server;
  if (proxyBypass && document.activeElement !== proxyBypass) proxyBypass.value = proxyState?.bypass || '';
  if (proxyUser && document.activeElement !== proxyUser) proxyUser.value = proxyState?.username || '';
  if (proxyUser) proxyUser.placeholder = proxyState?.hasPassword ? 'Password saved' : 'Optional username';
  if (proxyPass) proxyPass.value = '';
}

async function loadProxy() {
  try {
    const response = await fetch('/api/browser/proxy', { credentials: 'same-origin' });
    if (!response.ok) return;
    renderProxy((await response.json()).proxy);
  } catch {
    /* proxy settings are optional */
  }
}

proxyToggle?.addEventListener('click', () => {
  if (!proxyPanel) return;
  proxyPanel.hidden = !proxyPanel.hidden;
  if (!proxyPanel.hidden) {
    loadProxy();
    proxyUrl?.focus();
  }
});

async function applyProxy(method, body) {
  try {
    const response = await fetch('/api/browser/proxy', {
      method,
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      toast(data.error || `Proxy update failed (${response.status}).`);
      return false;
    }
    renderProxy(data.proxy);
    if (proxyPanel) proxyPanel.hidden = true;
    toast(data.proxy?.server ? 'Proxy saved — restarting the browser.' : 'Proxy disabled — restarting the browser.');
    await fetch('/api/browser/restart', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    connect();
    return true;
  } catch {
    toast('Could not update the proxy.');
    return false;
  }
}

proxyForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  const server = proxyUrl?.value.trim() || '';
  if (!server) {
    toast('Enter a proxy address such as http://host:port.');
    return;
  }
  applyProxy('POST', {
    server,
    username: proxyUser?.value.trim() || '',
    password: proxyPass?.value || '',
    bypass: proxyBypass?.value.trim() || '',
  });
});

document.querySelector('[data-cb="proxy-off"]')?.addEventListener('click', () => applyProxy('DELETE'));

/* ----------------------------------------------------------------- audio */

function setAudioButton() {
  if (!audioBtn) return;
  if (!audioInfo) {
    audioBtn.disabled = true;
    audioBtn.classList.remove('on');
    audioBtn.title = 'Audio is not available on the server';
    return;
  }
  audioBtn.disabled = false;
  const playing = Boolean(audioCtx) && !audioMuted;
  audioBtn.classList.toggle('on', playing);
  audioBtn.innerHTML = `<i data-lucide="${playing ? 'volume-2' : 'volume-x'}"></i>`;
  paintIcons(audioBtn);
  audioBtn.title = playing ? 'Mute' : 'Sound — click to enable';
}

async function enableAudio() {
  if (!audioInfo) return false;
  if (audioCtx) {
    await audioCtx.resume().catch(() => {});
    return true;
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) {
    toast('This browser cannot play audio.');
    return false;
  }
  try {
    audioCtx = new Ctx({ latencyHint: 'interactive' });
    const url = URL.createObjectURL(new Blob([AUDIO_WORKLET], { type: 'application/javascript' }));
    await audioCtx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    audioNode = new AudioWorkletNode(audioCtx, 'cascade-pcm', { numberOfInputs: 0, outputChannelCount: [2] });
    audioGain = audioCtx.createGain();
    audioGain.gain.value = audioMuted ? 0 : 1;
    audioNode.connect(audioGain).connect(audioCtx.destination);
    await audioCtx.resume().catch(() => {});
    return true;
  } catch {
    audioCtx = null;
    audioNode = null;
    audioGain = null;
    toast('Audio playback failed to start.');
    return false;
  }
}

function pushPcm(buffer) {
  if (!audioNode || !audioCtx || audioCtx.state !== 'running') return;
  const channels = audioInfo?.channels || 2;
  const samples = new Int16Array(buffer);
  const frames = Math.floor(samples.length / channels);
  if (!frames) return;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) {
    const l = samples[i * channels] / 32768;
    left[i] = l;
    right[i] = channels > 1 ? samples[i * channels + 1] / 32768 : l;
  }
  audioNode.port.postMessage({ left, right });
  audioBytes += buffer.byteLength;
}

function setAudioInfo(info) {
  if (!info?.available) {
    audioInfo = null;
    setAudioButton();
    if (!audioHinted && info?.reason) {
      audioHinted = true;
      toast(info.reason);
    }
    return;
  }
  audioInfo = { sampleRate: info.sampleRate || 48000, channels: info.channels || 2 };
  setAudioButton();
}

audioBtn?.addEventListener('click', async () => {
  if (!audioInfo) return;
  if (!audioCtx) {
    if (!(await enableAudio())) return;
    audioMuted = false;
    localStorage.setItem('cb-audio-muted', '0');
    setAudioButton();
    return;
  }
  audioMuted = !audioMuted;
  localStorage.setItem('cb-audio-muted', audioMuted ? '1' : '0');
  if (audioGain) audioGain.gain.value = audioMuted ? 0 : 1;
  setAudioButton();
});

/* -------------------------------------------------------------- mouse lock */

function setLocked(next) {
  locked = next;
  document.body.classList.toggle('cb-locked', next);
  cursor.hidden = true;
  lockBtn?.classList.toggle('on', next);
  const label = lockBtn?.querySelector('span');
  if (label) label.textContent = next ? 'Mouse locked' : 'Mouse lock';
  setStatus(next ? 'Mouse locked — Esc releases' : 'Connected');
}

lockBtn?.addEventListener('click', async () => {
  if (document.pointerLockElement === stage) {
    document.exitPointerLock();
    return;
  }
  try {
    await stage.requestPointerLock();
  } catch {
    toast('The browser blocked mouse lock. Click the page first.');
  }
});

document.addEventListener('pointerlockchange', () => {
  setLocked(document.pointerLockElement === stage);
});

/* ----------------------------------------------------------------- toolbar */

addressBar?.addEventListener('submit', (event) => {
  event.preventDefault();
  const value = urlInput.value.trim();
  if (!value) return;
  send({ type: 'navigate', url: value });
  urlInput.blur();
  stage.focus({ preventScroll: true });
});

/* Chrome-style shortcuts for the app's own tab strip. */
document.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) {
    if (event.altKey && event.key === 'ArrowLeft') {
      event.preventDefault();
      send({ type: 'back' });
    } else if (event.altKey && event.key === 'ArrowRight') {
      event.preventDefault();
      send({ type: 'forward' });
    }
    return;
  }
  const key = event.key.toLowerCase();
  if (key === 'f') {
    event.preventDefault();
    openFind();
  } else if (key === 't') {
    event.preventDefault();
    send({ type: 'tab-new' });
  } else if (key === 'w') {
    const active = tabs.find((tab) => tab.active);
    if (!active) return;
    event.preventDefault();
    send({ type: 'tab-close', id: active.id });
  }
});

document.querySelector('[data-cb="back"]')?.addEventListener('click', () => send({ type: 'back' }));
document.querySelector('[data-cb="forward"]')?.addEventListener('click', () => send({ type: 'forward' }));
document.querySelector('[data-cb="reload"]')?.addEventListener('click', () => send({ type: 'reload' }));
document.querySelector('[data-cb="home"]')?.addEventListener('click', () => send({ type: 'home' }));
document.querySelector('[data-cb="clear"]')?.addEventListener('click', () => {
  if (!confirm('Clear cookies, local storage and cache for this browser profile?')) return;
  send({ type: 'clear-data' });
});

document.querySelector('[data-cb="fullscreen"]')?.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await stage.requestFullscreen();
  } catch {
    toast('Fullscreen was blocked by the browser.');
  }
});

document.querySelector('[data-cb="restart"]')?.addEventListener('click', async () => {
  if (!confirm('Start a fresh Chromium process? Cookies and logins are kept.')) return;
  closedOnPurpose = true;
  try { socket?.close(); } catch { /* ignore */ }
  setStatus('Restarting browser…');
  try {
    await fetch('/api/browser/restart', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  } catch { /* the reconnect below reports the real state */ }
  closedOnPurpose = false;
  connect();
});

document.addEventListener('fullscreenchange', () => {
  requestAnimationFrame(() => { fitCanvas(); sendViewport(); });
});

/* -------------------------------------------------------------- connection */

function handleMessage(message) {
  switch (message.type) {
    case 'frame':
      drawFrame(message.data, message.width, message.height);
      break;
    case 'ready':
      connected = true;
      hideOverlay();
      if (message.viewport) {
        frame = { width: message.viewport.width, height: message.viewport.height };
      }
      /* The server ignored any resize sent while it was still launching, so
         force a fresh comparison against its reported viewport. */
      lastViewport = { width: 0, height: 0 };
      fitCanvas();
      syncViewport();
      setStatus('Connected');
      if (message.audio !== undefined) setAudioInfo(message.audio);
      break;
    case 'state': {
      if (document.activeElement !== urlInput) {
        urlInput.value = message.url === 'about:blank' ? '' : message.url || '';
      }
      if (message.title) document.title = `${message.title} · Cascade Browser`;
      if (backBtn) backBtn.disabled = !message.canGoBack;
      if (forwardBtn) forwardBtn.disabled = !message.canGoForward;
      currentUrl = message.url || '';
      if (Array.isArray(message.tabs)) renderTabs(message.tabs);
      updateStar();
      break;
    }
    case 'tabs':
      renderTabs(message.tabs);
      break;
    case 'audio':
      setAudioInfo({ available: true, ...message });
      break;
    case 'audio-unavailable':
      setAudioInfo({ available: false, reason: message.reason });
      break;
    case 'notice':
      toast(message.message);
      break;
    case 'download': {
      downloads = [
        { name: message.name || message.filename, size: message.size || 0, url: message.url },
        ...downloads.filter((entry) => entry.name !== (message.name || message.filename)),
      ].slice(0, 24);
      renderDownloads();
      toast(`Downloaded ${message.filename} — open the downloads button to save it`);
      break;
    }
    case 'find-result':
      if (findCount) findCount.textContent = message.found ? 'Match' : 'No matches';
      break;
    case 'upload-request':
      requestUpload(message);
      break;
    case 'dialog':
      toast(`${message.kind}: ${message.message}`);
      break;
    case 'unavailable':
      connected = false;
      showOverlay(message.error || 'The browser could not start.', false);
      setStatus('Unavailable');
      break;
    case 'error':
      toast(message.error);
      break;
    default:
      break;
  }
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  attempts += 1;
  const delay = Math.min(15000, 800 * 2 ** Math.min(attempts, 4));
  setStatus(`Disconnected — retrying in ${Math.round(delay / 1000)}s`);
  reconnectTimer = setTimeout(() => connect(), delay);
}

async function connect() {
  clearTimeout(reconnectTimer);
  closedOnPurpose = false;
  try { socket?.close(); } catch { /* ignore */ }
  socket = null;
  connected = false;
  setStatus('Starting Chromium…');
  showOverlay('Starting Chromium…', false);

  let response;
  try {
    response = await fetch('/api/browser/token', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  } catch {
    showOverlay('Could not reach the Cascade server.', true);
    return;
  }
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    showOverlay(body.error || `Browser unavailable (${response.status}).`, response.status !== 501);
    setStatus('Unavailable');
    return;
  }
  token = (await response.json()).token;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${protocol}//${location.host}/browser/ws?token=${encodeURIComponent(token)}`);

  socket.addEventListener('open', () => {
    attempts = 0;
    lastViewport = { width: 0, height: 0 };
    setStatus('Connected');
    hideOverlay();
    syncViewport();
  });
  socket.binaryType = 'arraybuffer';
  socket.addEventListener('message', (event) => {
    if (event.data instanceof ArrayBuffer) {
      pushPcm(event.data);
      return;
    }
    if (typeof event.data !== 'string') return;
    try { handleMessage(JSON.parse(event.data)); } catch { /* ignore malformed frames */ }
  });
  socket.addEventListener('close', () => {
    connected = false;
    if (closedOnPurpose) return;
    scheduleReconnect();
  });
  socket.addEventListener('error', () => {
    /* close fires afterwards and schedules the reconnect */
  });
}

const resizeObserver = new ResizeObserver(() => {
  fitCanvas();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(sendViewport, 220);
});
resizeObserver.observe(stage);

stage.addEventListener('focus', () => stage.classList.add('focused'));
stage.addEventListener('blur', () => stage.classList.remove('focused'));

window.__CASCADE_BROWSER__ = {
  connect,
  send,
  state: () => ({
    connected,
    locked,
    frame,
    width: canvas.width,
    height: canvas.height,
    audio: { available: Boolean(audioInfo), context: audioCtx?.state || 'none', muted: audioMuted, bytes: audioBytes },
  }),
};

fitCanvas();
setAudioButton();
loadBookmarks();
loadDownloads();
loadProxy();
connect();
