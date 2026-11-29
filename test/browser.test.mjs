import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  normalizeBrowserUrl,
  normalizeProxySettings,
  normalizeBookmark,
  issueBrowserToken,
  verifyBrowserToken,
  browserAvailability,
  safeDownloadName,
  downloadFilePath,
} from '../src/browser.js';

test('browser URLs require http(s) and gain a scheme when omitted', () => {
  assert.equal(normalizeBrowserUrl('example.com'), 'https://example.com/');
  assert.equal(normalizeBrowserUrl('  example.com/a?b=1  '), 'https://example.com/a?b=1');
  assert.equal(normalizeBrowserUrl('http://localhost:8080/x'), 'http://localhost:8080/x');
  assert.equal(normalizeBrowserUrl('https://user:pass@example.com/'), 'https://user:pass@example.com/');
});

test('browser URLs reject unsupported schemes and empty input', () => {
  assert.equal(normalizeBrowserUrl(''), null);
  assert.equal(normalizeBrowserUrl('   '), null);
  assert.equal(normalizeBrowserUrl('javascript:alert(1)'), null);
  assert.equal(normalizeBrowserUrl('file:///etc/passwd'), null);
  assert.equal(normalizeBrowserUrl('chrome://settings'), null);
  assert.equal(normalizeBrowserUrl('data:text/html,<h1>x</h1>'), null);
});

test('browser tokens round trip and reject tampering', () => {
  const token = issueBrowserToken('user-42');
  const payload = verifyBrowserToken(token);
  assert.equal(payload?.userId, 'user-42');

  const [body, signature] = token.split('.');
  const tampered = `${body.slice(0, -1)}${body.endsWith('A') ? 'B' : 'A'}.${signature}`;
  assert.equal(verifyBrowserToken(tampered), null);
  assert.equal(verifyBrowserToken(`${body}.${signature}x`), null);
  assert.equal(verifyBrowserToken('not-a-token'), null);
  assert.equal(verifyBrowserToken('a.b'), null);
});

test('proxy settings normalize schemes, ports and credentials', () => {
  assert.deepEqual(normalizeProxySettings({ server: 'proxy.example.com:8080' }), {
    server: 'http://proxy.example.com:8080', username: '', password: '', bypass: '',
  });
  assert.equal(normalizeProxySettings({ server: 'socks5://127.0.0.1:1080' }).server, 'socks5://127.0.0.1:1080');
  assert.equal(normalizeProxySettings({ server: 'https://proxy.example.com' }).server, 'https://proxy.example.com:443');

  const auth = normalizeProxySettings({ server: 'http://proxy:3128', username: 'kid', password: 'secret', bypass: 'localhost, 127.0.0.1' });
  assert.equal(auth.username, 'kid');
  assert.equal(auth.password, 'secret');
  assert.equal(auth.bypass, 'localhost, 127.0.0.1');
  assert.equal(normalizeProxySettings({ server: 'http://user:pw@proxy:3128' }).username, 'user');
});

test('proxy settings reject unusable addresses', () => {
  assert.equal(normalizeProxySettings({}), null);
  assert.equal(normalizeProxySettings({ server: 'ftp://host:21' }), null);
  assert.equal(normalizeProxySettings({ server: 'http://' }), null);
  assert.equal(normalizeProxySettings({ server: 'not a url' }), null);
});

test('bookmarks normalize to stable ids', () => {
  const mark = normalizeBookmark({ url: 'example.com/page', title: '  My   page ' });
  assert.equal(mark.url, 'https://example.com/page');
  assert.equal(mark.title, 'My page');
  assert.match(mark.id, /^[a-f0-9]{12}$/);
  assert.equal(normalizeBookmark({ url: 'javascript:alert(1)' }), null);
});

test('browser availability reports a concrete hint when Chromium is missing', () => {
  const availability = browserAvailability();
  assert.equal(typeof availability.available, 'boolean');
  assert.equal(typeof availability.profileRoot, 'string');
  if (!availability.available) assert.match(availability.hint, /Chromium|CASCADE_BROWSER_EXECUTABLE/);
});

test('download names never escape the per-account download folder', () => {
  assert.equal(safeDownloadName('../../etc/passwd'), 'passwd');
  assert.equal(safeDownloadName('..'), '');
  assert.equal(safeDownloadName(''), '');
  assert.equal(safeDownloadName('report final.pdf'), 'report_final.pdf');
  assert.equal(safeDownloadName('a/b/c.txt'), 'c.txt');

  const inside = downloadFilePath('user-7', '../../etc/passwd');
  assert.equal(path.basename(inside), 'passwd');
  assert.match(inside, /browser[/\\]downloads[/\\]user-user-7[/\\]passwd$/);
  assert.equal(downloadFilePath('user-7', '..'), null);
  assert.equal(downloadFilePath('user-7', ''), null);
});
