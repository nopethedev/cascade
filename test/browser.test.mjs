import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBrowserUrl, issueBrowserToken, verifyBrowserToken, browserAvailability } from '../src/browser.js';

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

test('browser availability reports a concrete hint when Chromium is missing', () => {
  const availability = browserAvailability();
  assert.equal(typeof availability.available, 'boolean');
  assert.equal(typeof availability.profileRoot, 'string');
  if (!availability.available) assert.match(availability.hint, /Chromium|CASCADE_BROWSER_EXECUTABLE/);
});
