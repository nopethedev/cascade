import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { WebSocketServer } from 'ws';
import multer from 'multer';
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
/* new: Chromium's new headless mode (the full browser, not the headless shell).
   shell: Playwright's legacy headless. 0/headful: a real window on a display
   (Xvfb works) for sites that only trust a visible browser. */
const HEADLESS_MODE = String(process.env.CASCADE_BROWSER_HEADLESS || 'new').trim().toLowerCase();
const BASE_ARGS = [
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
  '--lang=en-US,en',
  /* Avoid the "Chrome is being controlled by automated software" surface and
     the flag bot checks look for first. */
  '--disable-blink-features=AutomationControlled',
  `--window-size=${DEFAULT_VIEWPORT.width},${DEFAULT_VIEWPORT.height}`,
];

const sessions = new Map();

/* Page file pickers are answered by the Cascade client; the bytes only need to
   reach Chromium's chooser, so they never go through the normal file store. */
const uploadMemory = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 64 * 1024 * 1024, files: 12, fields: 4 },
});

/* -------------------------------------------------------------------------- */
/* Audio                                                                      */
/* -------------------------------------------------------------------------- */

const AUDIO_RATE = 48000;
const AUDIO_CHANNELS = 2;
const AUDIO_ENABLED = String(process.env.CASCADE_BROWSER_AUDIO || '1') !== '0';
const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';
/* ffmpeg input override: a file (looped) or any other ffmpeg input string. The
   default is the PulseAudio monitor of the null sink Chromium plays into. */
const AUDIO_SOURCE = String(process.env.CASCADE_BROWSER_AUDIO_SOURCE || '').trim();
const AUDIO_SINK = 'cascade';

let pulsePromise = null;

function audioUnavailable(reason) {
  return { available: false, reason };
}

/** Start one PulseAudio daemon with a null sink; Chromium plays into it and
 *  ffmpeg reads the monitor, which gives us the tab's audio without a speaker. */
async function ensurePulse() {
  if (process.env.PULSE_SERVER) return process.env.PULSE_SERVER;
  if (pulsePromise) return pulsePromise;
  pulsePromise = (async () => {
    const root = process.getuid?.() === 0;
    const runtime = root ? '/run/pulse' : path.join('/tmp', `cascade-pulse-${process.getuid?.() ?? 'user'}`);
    await fsp.mkdir(runtime, { recursive: true, mode: 0o700 });
    const socket = path.join(runtime, 'native');
    const env = { ...process.env, PULSE_RUNTIME_PATH: runtime, XDG_RUNTIME_DIR: runtime };
    const child = spawn('pulseaudio', [
      '-n', '--daemonize=no', '--exit-idle-time=-1', '--log-target=stderr',
      ...(root ? ['--system', `--system-runtime-path=${runtime}`] : []),
      `--load=module-null-sink sink_name=${AUDIO_SINK}`,
      `--load=module-native-protocol-unix socket=${socket}`,
    ], { env, stdio: ['ignore', 'ignore', 'ignore'] });
    child.on('error', () => { pulsePromise = null; });
    child.unref?.();
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (fs.existsSync(socket)) return `unix:${socket}`;
      if (child.exitCode !== null) return null;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  })().catch(() => null);
  const server = await pulsePromise;
  if (!server) pulsePromise = null;
  return server;
}

/** Audio for pages is captured to raw 48 kHz stereo PCM and broadcast next to
 *  the video frames; the client plays it through an AudioWorklet. */
async function startAudio(session) {
  if (!AUDIO_ENABLED) {
    session.audio = audioUnavailable('Audio is disabled by CASCADE_BROWSER_AUDIO=0.');
    return;
  }
  let inputArgs;
  let env = process.env;
  if (AUDIO_SOURCE) {
    /* -re paces file sources at real time; without it a short clip is decoded
       as fast as the disk allows and floods the socket. */
    const loop = fs.existsSync(AUDIO_SOURCE) ? ['-re', '-stream_loop', '-1'] : [];
    inputArgs = [...loop, '-i', AUDIO_SOURCE];
  } else {
    const server = await ensurePulse();
    if (!server) {
      session.audio = audioUnavailable('Audio needs PulseAudio (apk add pulseaudio) on the server.');
      return;
    }
    env = { ...process.env, PULSE_SERVER: server };
    inputArgs = ['-f', 'pulse', '-i', `${AUDIO_SINK}.monitor`];
  }

  const proc = spawn(FFMPEG_PATH, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', ...inputArgs,
    '-ac', String(AUDIO_CHANNELS), '-ar', String(AUDIO_RATE), '-f', 's16le', 'pipe:1',
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });

  session.audio = { available: true, sampleRate: AUDIO_RATE, channels: AUDIO_CHANNELS };
  session.audioProc = proc;

  proc.stdout.on('data', (chunk) => {
    if (!session.clients.size) return;
    for (const client of session.clients) {
      if (client.readyState === client.OPEN) {
        try {
          client.send(chunk, { binary: true });
        } catch {
          /* socket vanished mid-chunk */
        }
      }
    }
  });
  proc.stderr.on('data', () => {});
  proc.on('error', () => {
    session.audio = audioUnavailable('ffmpeg is not installed on the server.');
    session.audioProc = null;
    broadcast(session, { type: 'audio-unavailable', reason: session.audio.reason });
  });
  proc.on('exit', () => {
    session.audioProc = null;
  });
}

function stopAudio(session) {
  if (!session.audioProc) return;
  try {
    session.audioProc.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  session.audioProc = null;
}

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

const DOWNLOAD_LIMIT = 24;

/** Keeps a download to one plain filename so it can never escape its folder
 *  or break the Content-Disposition header. */
export function safeDownloadName(input) {
  const base = path.posix.basename(String(input || '').replace(/\\/g, '/'))
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 120);
  return !base || base === '.' || base === '..' ? '' : base;
}

/** Resolves a download for one account, or null when the name is unusable. */
export function downloadFilePath(userId, name) {
  const safe = safeDownloadName(name);
  if (!safe) return null;
  const dir = downloadDir(userId);
  const full = path.join(dir, safe);
  return path.dirname(path.resolve(full)) === path.resolve(dir) ? full : null;
}

export async function listDownloads(userId) {
  const dir = downloadDir(userId);
  try {
    const entries = [];
    for (const name of (await fsp.readdir(dir)).slice(0, 200)) {
      const safe = safeDownloadName(name);
      if (!safe) continue;
      const stat = await fsp.stat(path.join(dir, name)).catch(() => null);
      if (!stat?.isFile()) continue;
      entries.push({ name: safe, size: stat.size, at: stat.mtimeMs });
    }
    return entries.sort((a, b) => b.at - a.at).slice(0, DOWNLOAD_LIMIT);
  } catch {
    return [];
  }
}

/** Avoids overwriting an earlier download with the same filename. */
async function uniqueDownloadTarget(dir, name) {
  const split = /^(.*?)(\.[^.]*)?$/.exec(name);
  const stem = split?.[1] || name;
  const ext = split?.[2] || '';
  for (let index = 0; index < 40; index += 1) {
    const candidate = index === 0 ? name : `${stem}-${index}${ext}`;
    const free = await fsp.access(path.join(dir, candidate)).then(() => false).catch(() => true);
    if (free) return path.join(dir, candidate);
  }
  return path.join(dir, `${Date.now().toString(36)}-${name}`);
}

function bookmarkFile(userId) {
  return path.join(dataDir(), 'browser', 'bookmarks', `user-${String(userId).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
}

/** A bookmark is just an id derived from the URL plus a title. */
export function normalizeBookmark(input) {
  const url = normalizeBrowserUrl(input?.url);
  if (!url) return null;
  const title = String(input?.title || '').trim().replace(/\s+/g, ' ').slice(0, 120) || url;
  const id = crypto.createHash('sha1').update(url).digest('hex').slice(0, 12);
  return { id, url, title };
}

export async function readBookmarks(userId) {
  try {
    const raw = await fsp.readFile(bookmarkFile(userId), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((entry) => entry && entry.id && entry.url).slice(0, 200) : [];
  } catch {
    return [];
  }
}

const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

function proxyFile(userId) {
  return path.join(dataDir(), 'browser', 'proxy', `user-${String(userId).replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
}

/** Accepts host:port with an optional scheme and credentials (inline or as
 *  fields). Returns the stored shape, or null when the address is unusable. */
export function normalizeProxySettings(input) {
  const raw = String(input?.server ?? '').trim();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (!PROXY_PROTOCOLS.has(parsed.protocol) || !parsed.hostname) return null;
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '');
  if (!port) return null;
  const username = String(input?.username || parsed.username || '').slice(0, 200);
  const password = String(input?.password || parsed.password || '').slice(0, 200);
  const bypass = String(input?.bypass ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 20)
    .join(', ');
  return { server: `${parsed.protocol}//${parsed.hostname}:${port}`, username, password, bypass };
}

function proxyView(settings) {
  if (!settings) return null;
  return {
    server: settings.server,
    username: settings.username || '',
    bypass: settings.bypass || '',
    hasPassword: Boolean(settings.password),
  };
}

export async function readProxy(userId) {
  try {
    const parsed = JSON.parse(await fsp.readFile(proxyFile(userId), 'utf8'));
    if (parsed?.server) return normalizeProxySettings(parsed) || parsed;
  } catch {
    /* no per-user proxy configured */
  }
  const envServer = process.env.CASCADE_BROWSER_PROXY;
  if (envServer) {
    return normalizeProxySettings({
      server: envServer,
      username: process.env.CASCADE_BROWSER_PROXY_USERNAME,
      password: process.env.CASCADE_BROWSER_PROXY_PASSWORD,
    });
  }
  return null;
}

async function writeProxy(userId, settings) {
  const file = proxyFile(userId);
  if (!settings) {
    await fsp.rm(file, { force: true });
    return;
  }
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(settings, null, 2), { mode: 0o600 });
}

async function writeBookmarks(userId, bookmarks) {
  const file = bookmarkFile(userId);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(bookmarks.slice(0, 200), null, 2));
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
  const tabs = await listTabs(session).catch(() => []);
  broadcast(session, {
    type: 'state',
    url: session.page.url(),
    title,
    canGoBack,
    canGoForward,
    viewport: session.viewport,
    tabs,
  });
}

function launchVariant(executablePath, mode, proxy, audioEnv = {}) {
  const args = [...BASE_ARGS];
  if (proxy?.bypass) args.push(`--proxy-bypass-list=${proxy.bypass.split(/\s*,\s*/).join(';')}`);
  const base = {
    executablePath,
    viewport: { ...DEFAULT_VIEWPORT },
    acceptDownloads: true,
    args,
    env: { ...process.env, ...audioEnv },
    ...(proxy?.server
      ? { proxy: { server: proxy.server, username: proxy.username || undefined, password: proxy.password || undefined } }
      : {}),
  };
  if (mode === 'shell' || mode === 'legacy') return { ...base, headless: true };
  if (mode === 'headful' || mode === '0' || mode === 'false') {
    return { ...base, headless: false, ignoreDefaultArgs: ['--enable-automation'] };
  }
  return {
    ...base,
    headless: false,
    ignoreDefaultArgs: ['--headless', '--enable-automation'],
    args: [...BASE_ARGS, '--headless=new'],
  };
}

async function launchWithMode(userId, executablePath, mode, proxy, audioEnv) {
  const context = await chromium.launchPersistentContext(profileDir(userId), launchVariant(executablePath, mode, proxy, audioEnv));
  /* Sites commonly gate captchas on this flag; a real interactive Chromium
     reports false, so match it inside every frame. */
  await context.addInitScript(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => false, configurable: true });
    } catch {
      /* older engines keep the native value */
    }
  }).catch(() => {});
  const page = context.pages()[0] || (await context.newPage());
  page.setDefaultTimeout(30000);
  return { context, page };
}

async function launchContext(userId) {
  const executablePath = resolveExecutable();
  if (!executablePath) {
    const error = new Error(browserAvailability().hint);
    error.code = 'NO_BROWSER';
    throw error;
  }
  await fsp.mkdir(profileDir(userId), { recursive: true });
  const proxy = await readProxy(userId);
  /* Chromium plays into the capture sink, not a physical device. */
  let audioEnv = {};
  if (AUDIO_ENABLED && !AUDIO_SOURCE) {
    const server = await ensurePulse();
    if (server) audioEnv = { PULSE_SERVER: server, PULSE_SINK: AUDIO_SINK };
  }
  if (HEADLESS_MODE === 'shell' || HEADLESS_MODE === 'legacy') {
    return launchWithMode(userId, executablePath, 'shell', proxy, audioEnv);
  }
  if (HEADLESS_MODE === 'headful' || HEADLESS_MODE === '0' || HEADLESS_MODE === 'false') {
    return launchWithMode(userId, executablePath, 'headful', proxy, audioEnv);
  }
  try {
    return await launchWithMode(userId, executablePath, 'new', proxy, audioEnv);
  } catch {
    /* Builds without new headless fall back to the legacy shell. */
    return launchWithMode(userId, executablePath, 'shell', proxy, audioEnv);
  }
}

/** Rewrite the "HeadlessChrome" product token so challenge scripts see the
 *  same UA a normal Chromium install sends. */
async function applyUserAgent(session, page) {
  try {
    const cdp = await ensureCdp(session, page);
    const ua = await cdp.send('Runtime.evaluate', { expression: 'navigator.userAgent', returnByValue: true })
      .then((result) => result?.result?.value || '')
      .catch(() => '');
    const cleaned = String(ua || '').replace(/HeadlessChrome/g, 'Chrome');
    if (!cleaned || cleaned === ua) return;
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: cleaned }).catch(() => {});
  } catch {
    /* the page may have closed already */
  }
}

function tabIdFor(session, page) {
  let id = session.tabIds.get(page);
  if (!id) {
    session.nextTabId += 1;
    id = `tab-${session.nextTabId}`;
    session.tabIds.set(page, id);
  }
  session.tabs.set(id, page);
  return id;
}

async function ensureCdp(session, page) {
  const existing = session.cdps.get(page);
  if (existing) return existing;
  const cdp = await session.context.newCDPSession(page);
  session.cdps.set(page, cdp);
  cdp.on('Page.screencastFrame', (frame) => {
    session.lastUsed = Date.now();
    if (page !== session.page) {
      cdp.send('Page.screencastFrameAck', { sessionId: frame.sessionId }).catch(() => {});
      return;
    }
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
  return cdp;
}

async function listTabs(session) {
  const pages = session.context.pages().filter((page) => !page.isClosed());
  const tabs = [];
  for (const page of pages) {
    const id = tabIdFor(session, page);
    let title = '';
    try {
      title = await page.title();
    } catch {
      title = '';
    }
    tabs.push({ id, url: page.url(), title, active: page === session.page });
  }
  return tabs;
}

async function broadcastTabs(session) {
  const tabs = await listTabs(session).catch(() => []);
  broadcast(session, { type: 'tabs', tabs });
  return tabs;
}

function attachPage(session, page) {
  if (session.attached.has(page)) return;
  session.attached.add(page);
  tabIdFor(session, page);
  page.setDefaultTimeout(30000);
  applyUserAgent(session, page);

  for (const eventName of ['load', 'domcontentloaded']) page.on(eventName, () => emitState(session));
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) emitState(session);
  });
  page.on('close', () => {
    const id = session.tabIds.get(page);
    if (id) session.tabs.delete(id);
    session.cdps.delete(page);
    for (const [key, entry] of session.choosers) {
      if (entry.page === page) session.choosers.delete(key);
    }
    broadcastTabs(session);
  });
  /* A page's file picker cannot exist in the streamed viewport, so it is
     answered by Cascade: the client picks a real file and we hand it to
     Chromium through the chooser Playwright already holds. */
  page.on('filechooser', (chooser) => {
    session.nextUploadId += 1;
    const id = `up-${session.nextUploadId}`;
    session.choosers.set(id, { chooser, page, at: Date.now() });
    broadcast(session, {
      type: 'upload-request', id, multiple: chooser.isMultiple(),
      tab: session.tabIds.get(page) || null, url: page.url(),
    });
    setTimeout(() => {
      const entry = session.choosers.get(id);
      if (!entry) return;
      session.choosers.delete(id);
      entry.chooser.setFiles([]).catch(() => {});
    }, 120000).unref?.();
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
      const dir = downloadDir(session.userId);
      await fsp.mkdir(dir, { recursive: true });
      const name = safeDownloadName(download.suggestedFilename()) || 'download';
      const target = await uniqueDownloadTarget(dir, name);
      await download.saveAs(target);
      const size = await fsp.stat(target).then((stat) => stat.size).catch(() => 0);
      broadcast(session, {
        type: 'download',
        filename: name,
        name: path.basename(target),
        size,
        url: `/api/browser/downloads/${encodeURIComponent(path.basename(target))}`,
      });
    } catch (error) {
      broadcast(session, { type: 'notice', message: `Download failed: ${error.message}` });
    }
  });
  page.on('crash', () => {
    broadcast(session, { type: 'error', error: 'The browser tab crashed. Reopen the session.' });
    closeSession(session.userId);
  });
}

/** Switch the stream and input target to another tab. */
async function activateTab(session, id) {
  const target = session.tabs.get(String(id));
  if (!target || target.isClosed() || target === session.page) return false;
  await stopScreencast(session);
  session.page = target;
  session.cdp = await ensureCdp(session, target);
  await startScreencast(session);
  return true;
}

async function newTab(session, url) {
  const page = await session.context.newPage();
  attachPage(session, page);
  await activateTab(session, tabIdFor(session, page));
  const target = normalizeBrowserUrl(url) || (START_URL === 'about:blank' ? 'about:blank' : START_URL);
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await emitState(session);
  return tabIdFor(session, page);
}

async function closeTab(session, id) {
  const target = session.tabs.get(String(id));
  if (!target || target.isClosed()) return;
  const wasActive = target === session.page;
  await target.close().catch(() => {});
  session.tabs.delete(String(id));
  if (!wasActive) {
    await broadcastTabs(session);
    return;
  }
  const remaining = [...session.tabs.values()].filter((page) => !page.isClosed());
  if (remaining.length) {
    await stopScreencast(session);
    session.page = remaining[0];
    session.cdp = await ensureCdp(session, session.page);
    await startScreencast(session);
    await emitState(session);
  } else {
    await newTab(session);
  }
}

async function createSession(userId) {
  const { context, page } = await launchContext(userId);
  const session = {
    userId: String(userId),
    context,
    page,
    cdp: null,
    clients: new Set(),
    viewport: { ...DEFAULT_VIEWPORT },
    screencasting: false,
    lastUsed: Date.now(),
    idleTimer: null,
    tabs: new Map(),
    tabIds: new WeakMap(),
    cdps: new WeakMap(),
    attached: new WeakSet(),
    nextTabId: 0,
    choosers: new Map(),
    nextUploadId: 0,
    audio: null,
    audioProc: null,
  };
  sessions.set(session.userId, session);

  for (const existing of context.pages()) attachPage(session, existing);
  if (!context.pages().includes(page)) attachPage(session, page);
  context.on('page', (opened) => {
    attachPage(session, opened);
    broadcastTabs(session);
  });

  session.cdp = await ensureCdp(session, page);
  tabIdFor(session, page);
  await startAudio(session);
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
  stopAudio(session);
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
    case 'tab-new':
      await newTab(session, message.url);
      return;
    case 'tab-close':
      await closeTab(session, message.id);
      return;
    case 'tab-activate':
      if (await activateTab(session, message.id)) await emitState(session);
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
    case 'find': {
      const text = String(message.text || '').slice(0, 200);
      if (!text) return;
      const found = await page.evaluate(({ query, backwards }) => {
        try {
          return window.find(query, false, Boolean(backwards), true, false, true, false);
        } catch {
          return false;
        }
      }, { query: text, backwards: Boolean(message.backwards) }).catch(() => false);
      broadcast(session, { type: 'find-result', text, found: Boolean(found) });
      return;
    }
    case 'find-clear':
      await page.evaluate(() => {
        try { window.getSelection()?.removeAllRanges(); } catch { /* ignore */ }
      }).catch(() => {});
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

  router.get('/api/browser/status', requireLogin, wrap(async (req, res) => {
    const session = sessions.get(String(req.user.id));
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...browserAvailability(),
      running: Boolean(session),
      url: session?.page && !session.page.isClosed() ? session.page.url() : null,
      viewport: session?.viewport || DEFAULT_VIEWPORT,
      clients: session?.clients.size || 0,
      tabs: session ? (await listTabs(session).catch(() => [])).length : 0,
      proxy: proxyView(await readProxy(req.user.id)),
      audio: session?.audio || { enabled: AUDIO_ENABLED },
    });
  }));

  router.get('/api/browser/proxy', requireLogin, wrap(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ proxy: proxyView(await readProxy(req.user.id)) });
  }));

  router.post('/api/browser/proxy', requireLogin, wrap(async (req, res) => {
    const settings = normalizeProxySettings(req.body);
    if (!settings) {
      return res.status(400).json({ error: 'Enter a proxy such as http://host:8080 or socks5://host:1080.' });
    }
    await writeProxy(req.user.id, settings);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ proxy: proxyView(settings), restartRequired: true });
  }));

  router.delete('/api/browser/proxy', requireLogin, wrap(async (req, res) => {
    await writeProxy(req.user.id, null);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ proxy: proxyView(await readProxy(req.user.id)), restartRequired: true });
  }));

  router.post('/api/browser/token', requireLogin, (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (!resolveExecutable()) return res.status(501).json({ error: browserAvailability().hint });
    res.json({ token: issueBrowserToken(req.user.id), expiresIn: TOKEN_TTL_MS });
  });

  router.get('/api/browser/bookmarks', requireLogin, wrap(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ bookmarks: await readBookmarks(req.user.id) });
  }));

  router.post('/api/browser/bookmarks', requireLogin, wrap(async (req, res) => {
    const entry = normalizeBookmark(req.body);
    if (!entry) return res.status(400).json({ error: 'Only http(s) pages can be bookmarked.' });
    const bookmarks = await readBookmarks(req.user.id);
    const next = bookmarks.some((item) => item.url === entry.url)
      ? bookmarks
      : [...bookmarks, entry];
    await writeBookmarks(req.user.id, next);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ bookmarks: next, added: entry });
  }));

  router.delete('/api/browser/bookmarks/:id', requireLogin, wrap(async (req, res) => {
    const bookmarks = await readBookmarks(req.user.id);
    const next = bookmarks.filter((item) => item.id !== String(req.params.id));
    await writeBookmarks(req.user.id, next);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ bookmarks: next });
  }));

  router.get('/api/browser/downloads', requireLogin, wrap(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ downloads: await listDownloads(req.user.id) });
  }));

  router.get('/api/browser/downloads/:name', requireLogin, wrap(async (req, res) => {
    const file = downloadFilePath(req.user.id, req.params.name);
    if (!file) return res.status(400).json({ error: 'Invalid download name.' });
    const stat = await fsp.stat(file).catch(() => null);
    if (!stat?.isFile()) return res.status(404).json({ error: 'That download is no longer available.' });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', String(stat.size));
    res.setHeader('Content-Disposition', `attachment; filename="${path.basename(file)}"`);
    fs.createReadStream(file).on('error', () => res.destroy()).pipe(res);
  }));

  router.post('/api/browser/uploads', requireLogin, uploadMemory.array('files', 12), wrap(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const session = sessions.get(String(req.user.id));
    const id = String(req.body?.uploadId || '');
    const entry = session?.choosers.get(id);
    if (!session || !entry) {
      return res.status(410).json({ error: 'That file prompt expired. Click the page again.' });
    }
    session.choosers.delete(id);
    const files = Array.isArray(req.files) ? req.files : [];
    if (!files.length) {
      await entry.chooser.setFiles([]).catch(() => {});
      return res.json({ ok: true, canceled: true });
    }
    /* A private folder per request keeps the user's own filename, which pages
       display, without two uploads ever colliding. */
    const dir = path.join(
      dataDir(), 'browser', 'uploads',
      `user-${String(req.user.id).replace(/[^a-zA-Z0-9_-]/g, '')}`,
      Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'),
    );
    const written = [];
    try {
      await fsp.mkdir(dir, { recursive: true });
      for (const [index, file] of files.entries()) {
        const name = safeDownloadName(file.originalname) || `upload-${index + 1}.bin`;
        const target = path.join(dir, name);
        await fsp.writeFile(target, file.buffer);
        written.push(target);
      }
      await entry.chooser.setFiles(written);
    } catch (error) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      return res.status(409).json({ error: `Could not attach the file: ${String(error.message || error)}` });
    }
    setTimeout(() => {
      fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }, 60000).unref?.();
    res.json({ ok: true, names: files.map((file) => file.originalname) });
  }));

  router.post('/api/browser/uploads/cancel', requireLogin, wrap(async (req, res) => {
    const session = sessions.get(String(req.user.id));
    const id = String(req.body?.uploadId || '');
    const entry = session?.choosers.get(id);
    if (entry) {
      session.choosers.delete(id);
      await entry.chooser.setFiles([]).catch(() => {});
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  }));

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
      audio: session.audio || (AUDIO_ENABLED ? null : audioUnavailable('Audio is disabled on the server.')),
    });
    if (session.audio?.available) {
      send(ws, { type: 'audio', sampleRate: session.audio.sampleRate, channels: session.audio.channels });
    }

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
