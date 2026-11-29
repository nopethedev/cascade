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

stage.addEventListener('pointermove', (event) => {
  if (locked) {
    send({ type: 'move-relative', dx: event.movementX || 0, dy: event.movementY || 0 });
    return;
  }
  if (!event.buttons && !event.pointerType) return;
  if (event.pointerType === 'mouse' && !event.buttons) {
    /* Hover still needs the remote cursor to move for menus and tooltips. */
    const point = remotePoint(event);
    send({ type: 'mouse', action: 'move', x: point.x, y: point.y, buttons: 0, modifiers: modifiers(event) });
    return;
  }
  const point = remotePoint(event);
  send({ type: 'mouse', action: 'move', x: point.x, y: point.y, buttons: heldButtons, modifiers: modifiers(event) });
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
const BLOCKED_COMBOS = new Set(['r', 'w', 't', 'n', 'l', 'p', 's', 'o', 'h', 'j']);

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
      break;
    case 'state': {
      if (document.activeElement !== urlInput) {
        urlInput.value = message.url === 'about:blank' ? '' : message.url || '';
      }
      if (message.title) document.title = `${message.title} · Cascade Browser`;
      if (backBtn) backBtn.disabled = !message.canGoBack;
      if (forwardBtn) forwardBtn.disabled = !message.canGoForward;
      break;
    }
    case 'notice':
      toast(message.message);
      break;
    case 'download':
      toast(`Downloaded ${message.filename}`);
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
  socket.addEventListener('message', (event) => {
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
  state: () => ({ connected, locked, frame, width: canvas.width, height: canvas.height }),
};

fitCanvas();
connect();
