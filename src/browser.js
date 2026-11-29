import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright-core';
import { config, dataDir } from './config.js';
import { requireLogin } from './auth.js';

/* Cascade Browser — a real Chromium session streamed into the workspace.
 *
 * One headless Playwright browser per signed-in user, rendered through the
 * DevTools screencast protocol and driven by forwarded mouse/keyboard input.
 * Cookies, localStorage and logins survive because every user gets a
 * persistent profile under data/browser/.
 */

const TOKEN_TTL_MS = 5 * 60 * 1000;
const IDLE_CLOSE_MS = 15 * 60 * 1000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 };
const MAX_VIEWPORT = { width: 2560, height: 1600 };
const MIN_VIEWPORT = { width: 320, height: 240 };
const FRAME_QUALITY = Math.max(20, Math.min(90, Number(process.env.CASCADE_BROWSER_QUALITY) || 62));
const START_URL = process.env.CASCADE_BROWSER_HOME || 'about:blank';

const sessions = new Map();

/* -------------------------------------------------------------------------- */
/* Tokens                                                                     */
/* -------------------------------------------------------------------------- */

function sign(payload) {
  return crypto.createHmac('sha256', config.sessionSecret).update(payload).digest('base64url');
}

export function issueBrowserToken(userId) {
  const body = Buffer.from(JSON.stringify({ userId: String(userId), exp: Date.now() + TOKEN_TTL_MS })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyBrowserToken(token) {
  const raw = String(token || '');
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = raw.slice(0, dot);
  const signature = raw.slice(dot + 1);
  const expected = sign(body);
  if (signature.length !== expected.length) return null;
  try {
    if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload?.userId || !payload?.exp || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Only real web pages are accepted; local files and chrome:// stay blocked. */
export function normalizeBrowserUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return parsed.toString();
}

export function resolveExecutable() {
  const candidates = [
    process.env.CASCADE_BROWSER_EXECUTABLE,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/snap/bin/chromium',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* unreadable candidate, keep looking */
    }
  }
  try {
    const bundled = chromium.executablePath();
    if (bundled && fs.existsSync(bundled)) return bundled;
  } catch {
    /* playwright browsers are not installed */
  }
  return null;
}

export function browserAvailability() {
  const executable = resolveExecutable();
  return {
    available: Boolean(executable),
    executable: executable || null,
    profileRoot: path.join(dataDir(), 'browser'),
    hint: executable ? null : 'Install Chromium (apk add chromium / apt install chromium) or set CASCADE_BROWSER_EXECUTABLE.',
  };
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, Number(value) || 0));
const buttonsMask = (buttons) => Math.max(0, Math.min(7, Number(buttons) || 0));
const modifierMask = (mods = {}) => (mods.alt ? 1 : 0) | (mods.ctrl ? 2 : 0) | (mods.meta ? 4 : 0) | (mods.shift ? 8 : 0);

function profileDir(userId) {
  return path.join(dataDir(), 'browser', `user-${String(userId).replace(/[^a-zA-Z0-9_-]/g, '')}`);
}

function downloadDir(userId) {
  return path.join(dataDir(), 'browser', 'downloads', `user-${String(userId).replace(/[^a-zA-Z0-9_-]/g, '')}`);
}

/* -------------------------------------------------------------------------- */
/* Session                                                                    */
/* -------------------------------------------------------------------------- */

function send(ws, payload) {
  if (ws.readyState === ws.OPEN) {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      /* the socket went away between the check and the send */
    }
  }
}

function broadcast(session, payload) {
  for (const client of session.clients) send(client, payload);
}

async function emitState(session) {
  if (!session?.page || session.page.isClosed()) return;
  let title = '';
  try {
    title = await session.page.title();
  } catch {
    title = '';
  }
  let canGoBack = false;
  let canGoForward = false;
  try {
    const history = await session.cdp.send('Page.getNavigationHistory');
    canGoBack = Number(history.currentIndex) > 0;
    canGoForward = Number(history.currentIndex) < (history.entries?.length || 1) - 1;
  } catch {
    /* history is unavailable on about:blank in some builds */
  }
  broadcast(session, {
    type: 'state',
    url: session.page.url(),
    title,
    canGoBack,
    canGoForward,
    viewport: session.viewport,
  });
}

async function launchContext(userId) {
  const executablePath = resolveExecutable();
  if (!executablePath) {
    const error = new Error(browserAvailability().hint);
    error.code = 'NO_BROWSER';
    throw error;
  }
  await fsp.mkdir(profileDir(userId), { recursive: true });
  const context = await chromium.launchPersistentContext(profileDir(userId), {
    executablePath,
    headless: true,
    viewport: { ...DEFAULT_VIEWPORT },
    acceptDownloads: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu-sandbox',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--autoplay-policy=no-user-gesture-required',
      '--ignore-gpu-blocklist',
      '--enable-unsafe-swiftshader',
      '--enable-webgl',
      `--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`,
    ],
  });
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(30000);
  return { context, page };
}

async function createSession(userId) {
  const { context, page } = await launchContext(userId);
  const cdp = await context.newCDPSession(page);
  const session = {
    userId: String(userId),
    context,
    page,
    cdp,
    clients: new Set(),
    viewport: { ...DEFAULT_VIEWPORT },
    screencasting: false,
    lastUsed: Date.now(),
    idleTimer: null,
  };
  sessions.set(session.userId, session);

  cdp.on('Page.screencastFrame', (frame) => {
    session.lastUsed = Date.now();
    if (session.clients.size) {
      broadcast(session, {
        type: 'frame',
        data: frame.data,
        width: frame.metadata?.deviceWidth || session.viewport.width,
        height: frame.metadata?.deviceHeight || session.viewport.height,
      });
    }
    cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
  });

  const stateEvents = ['load', 'domcontentloaded'];
  for (const eventName of stateEvents) page.on(eventName, () => emitState(session));
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) emitState(session);
  });
  page.on('dialog', async (dialog) => {
    broadcast(session, { type: 'dialog', kind: dialog.type(), message: dialog.message() });
    try {
      if (dialog.type() === 'beforeunload') await dialog.accept();
      else await dialog.dismiss();
    } catch {
      /* the dialog can disappear on its own */
    }
  });
  page.on('download', async (download) => {
    try {
      await fsp.mkdir(downloadDir(session.userId), { recursive: true });
      const name = String(download.suggestedFilename() || 'download').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'download';
      const target = path.join(downloadDir(session.userId), name);
      await download.saveAs(target);
      broadcast(session, { type: 'download', filename: name });
    } catch (error) {
      broadcast(session, { type: 'notice', message: `Download failed: ${error.message}` });
    }
  });
  page.on('crash', () => {
    broadcast(session, { type: 'error', error: 'The browser tab crashed. Reopen the session.' });
    closeSession(session.userId);
  });

  return session;
}

export async function getSession(userId) {
  const key = String(userId);
  const existing = sessions.get(key);
  if (existing) {
    existing.lastUsed = Date.now();
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    return existing;
  }
  return createSession(key);
}

export async function closeSession(userId) {
  const key = String(userId);
  const session = sessions.get(key);
  if (!session) return false;
  sessions.delete(key);
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.screencasting = false;
  for (const client of session.clients) {
    try {
      client.close(1000, 'session closed');
    } catch {
      /* already closed */
    }
  }
  session.clients.clear();
  try {
    await session.context.close();
  } catch {
    /* process may already be gone */
  }
  return true;
}

function scheduleIdleClose(session) {
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    if (!session.clients.size) closeSession(session.userId);
  }, IDLE_CLOSE_MS);
  session.idleTimer.unref?.();
}

/* -------------------------------------------------------------------------- */
/* Screencast                                                                 */
/* -------------------------------------------------------------------------- */

async function startScreencast(session) {
  if (session.screencasting) return;
  session.screencasting = true;
  try {
    await session.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: FRAME_QUALITY,
      maxWidth: session.viewport.width,
      maxHeight: session.viewport.height,
      everyNthFrame: 1,
    });
  } catch {
    session.screencasting = false;
  }
}

async function stopScreencast(session) {
  if (!session.screencasting) return;
  session.screencasting = false;
  try {
    await session.cdp.send('Page.stopScreencast');
  } catch {
    /* the page may be gone */
  }
}

async function applyViewport(session, width, height) {
  const next = {
    width: Math.round(clamp(width, MIN_VIEWPORT.width, MAX_VIEWPORT.width)),
    height: Math.round(clamp(height, MIN_VIEWPORT.height, MAX_VIEWPORT.height)),
  };
  if (next.width === session.viewport.width && next.height === session.viewport.height) return;
  session.viewport = next;
  try {
    await session.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: next.width,
      height: next.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    if (session.screencasting) {
      await stopScreencast(session);
      await startScreencast(session);
    }
  } catch {
    /* Emulation is best-effort on older builds */
  }
}

/* -------------------------------------------------------------------------- */
/* Input                                                                      */
/* -------------------------------------------------------------------------- */

async function dispatchMouse(session, message) {
  const { width, height } = session.viewport;
  const x = clamp(message.x, 0, width - 1);
  const y = clamp(message.y, 0, height - 1);
  const modifiers = modifierMask(message.modifiers);
  const buttons = buttonsMask(message.buttons);
  const button = ['none', 'left', 'middle', 'right'].includes(message.button) ? message.button : 'none';
  const type = message.action === 'down' ? 'mousePressed' : message.action === 'up' ? 'mouseReleased' : 'mouseMoved';
  const clickCount = message.action === 'down' ? 1 : 0;
  try {
    await session.cdp.send('Input.dispatchMouseEvent', {
      type,
      x,
      y,
      button,
      buttons,
      modifiers,
      clickCount,
      pointerType: 'mouse',
    });
  } catch {
    /* the page navigated mid-gesture */
  }
}

async function dispatchWheel(session, message) {
  const { width, height } = session.viewport;
  try {
    await session.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x: clamp(message.x, 0, width - 1),
      y: clamp(message.y, 0, height - 1),
      deltaX: Number(message.deltaX) || 0,
      deltaY: Number(message.deltaY) || 0,
      modifiers: modifierMask(message.modifiers),
      button: 'none',
      buttons: 0,
      pointerType: 'mouse',
    });
  } catch {
    /* ignore */
  }
}

async function dispatchKey(session, message) {
  const down = message.action !== 'up';
  const modifiers = modifierMask(message.modifiers);
  const keyCode = Math.max(0, Math.min(255, Number(message.keyCode) || 0));
  const text = typeof message.text === 'string' && message.text.length <= 4 ? message.text : '';
  const ctrlOrMeta = modifiers & 2 || modifiers & 4;
  try {
    await session.cdp.send('Input.dispatchKeyEvent', {
      type: down ? (text && !ctrlOrMeta ? 'keyDown' : 'rawKeyDown') : 'keyUp',
      key: String(message.key || ''),
      code: String(message.code || ''),
      modifiers,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      text: down && text && !ctrlOrMeta ? text : undefined,
      unmodifiedText: down && text && !ctrlOrMeta ? text : undefined,
      autoRepeat: Boolean(message.repeat),
    });
  } catch {
    /* ignore */
  }
}

/** Pointer-lock games read movementX/movementY, so relative motion is injected
 *  as a real DOM mouse event instead of an absolute CDP cursor move. */
async function dispatchRelativeMove(session, message) {
  const dx = Number(message.dx) || 0;
  const dy = Number(message.dy) || 0;
  if (!dx && !dy) return;
  try {
    await session.page.evaluate(({ dx: moveX, dy: moveY }) => {
      const target = document.pointerLockElement || document.body || document.documentElement;
      target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, movementX: moveX, movementY: moveY }));
    }, { dx, dy });
  } catch {
    /* the page may be mid-navigation */
  }
}

async function clearBrowsingData(session) {
  try {
    await session.context.clearCookies();
  } catch {
    /* ignore */
  }
  try {
    await session.cdp.send('Network.clearBrowserCache');
    await session.cdp.send('Network.clearBrowserCookies');
  } catch {
    /* CDP network domain may be unavailable */
  }
  try {
    const origin = new URL(session.page.url()).origin;
    if (origin && origin !== 'null') {
      await session.cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'local_storage,session_storage,indexeddb,websql,service_workers,cache_storage' });
    }
  } catch {
    /* about:blank and chrome:// have no clearable origin */
  }
}

/* -------------------------------------------------------------------------- */
/* WebSocket messages                                                         */
/* -------------------------------------------------------------------------- */

async function handleMessage(session, message) {
  if (!message || typeof message.type !== 'string') return;
  const page = session.page;
  switch (message.type) {
    case 'navigate': {
      const url = normalizeBrowserUrl(message.url);
      if (!url) {
        broadcast(session, { type: 'notice', message: 'Enter an http(s) address.' });
        return;
      }
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (error) {
        broadcast(session, { type: 'notice', message: `Navigation failed: ${String(error.message || error).split('\n')[0]}` });
      }
      await emitState(session);
      return;
    }
    case 'home':
      await page.goto(START_URL === 'about:blank' ? 'about:blank' : START_URL, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await emitState(session);
      return;
    case 'back':
      await page.goBack({ timeout: 15000 }).catch(() => {});
      await emitState(session);
      return;
    case 'forward':
      await page.goForward({ timeout: 15000 }).catch(() => {});
      await emitState(session);
      return;
    case 'reload':
      await page.reload({ timeout: 30000 }).catch(() => {});
      await emitState(session);
      return;
    case 'stop':
      await page.evaluate(() => window.stop()).catch(() => {});
      return;
    case 'resize':
      await applyViewport(session, message.width, message.height);
      return;
    case 'mouse':
      await dispatchMouse(session, message);
      return;
    case 'wheel':
      await dispatchWheel(session, message);
      return;
    case 'key':
      await dispatchKey(session, message);
      return;
    case 'text':
      if (typeof message.text === 'string' && message.text.length < 2000) {
        await session.cdp.send('Input.insertText', { text: message.text }).catch(() => {});
      }
      return;
    case 'move-relative':
      await dispatchRelativeMove(session, message);
      return;
    case 'clear-data':
      await clearBrowsingData(session);
      broadcast(session, { type: 'notice', message: 'Cookies and site data cleared.' });
      await page.reload({ timeout: 30000 }).catch(() => {});
      await emitState(session);
      return;
    default:
      return;
  }
}

/* -------------------------------------------------------------------------- */
/* HTTP routes                                                                */
/* -------------------------------------------------------------------------- */

export function createBrowserRouter() {
  const router = express.Router();
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  router.get('/browser', requireLogin, (req, res) => {
    res.render('browser', {
      title: 'Cascade Browser',
      shellClass: 'shell shell-wide browser-shell',
      availability: browserAvailability(),
    });
  });

  router.get('/api/browser/status', requireLogin, (req, res) => {
    const session = sessions.get(String(req.user.id));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...browserAvailability(),
      running: Boolean(session),
      url: session?.page && !session.page.isClosed() ? session.page.url() : null,
      viewport: session?.viewport || DEFAULT_VIEWPORT,
      clients: session?.clients.size || 0,
    });
  });

  router.post('/api/browser/token', requireLogin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!resolveExecutable()) return res.status(501).json({ error: browserAvailability().hint });
    res.json({ token: issueBrowserToken(req.user.id), expiresIn: TOKEN_TTL_MS });
  });

  router.post('/api/browser/restart', requireLogin, wrap(async (req, res) => {
    await closeSession(req.user.id);
    res.json({ ok: true });
  }));

  router.post('/api/browser/close', requireLogin, wrap(async (req, res) => {
    await closeSession(req.user.id);
    res.json({ ok: true });
  }));

  return router;
}

/* -------------------------------------------------------------------------- */
/* WebSocket endpoint                                                         */
/* -------------------------------------------------------------------------- */

export function startBrowserServer(httpServer) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== '/browser/ws') return;
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, url));
  });

  wss.on('connection', async (ws, req, url) => {
    const payload = verifyBrowserToken(url?.searchParams.get('token'));
    if (!payload) {
      ws.close(4003, 'invalid token');
      return;
    }
    let session;
    try {
      session = await getSession(payload.userId);
    } catch (error) {
      send(ws, { type: 'unavailable', error: error.code === 'NO_BROWSER' ? browserAvailability().hint : String(error.message || error) });
      ws.close(1011, 'browser unavailable');
      return;
    }

    session.clients.add(ws);
    session.lastUsed = Date.now();
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    ws.on('error', () => {});

    await startScreencast(session);
    await emitState(session);
    send(ws, {
      type: 'ready',
      viewport: session.viewport,
      url: session.page.url(),
      limit: MAX_VIEWPORT,
    });

    ws.on('message', async (data, isBinary) => {
      if (isBinary) return;
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      session.lastUsed = Date.now();
      try {
        await handleMessage(session, message);
      } catch (error) {
        send(ws, { type: 'notice', message: String(error.message || error) });
      }
    });

    ws.on('close', () => {
      session.clients.delete(ws);
      if (!session.clients.size) {
        stopScreencast(session);
        scheduleIdleClose(session);
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        /* ignore */
      }
    }
  }, 30000);
  heartbeat.unref?.();

  wss.on('close', () => clearInterval(heartbeat));
  return wss;
}
