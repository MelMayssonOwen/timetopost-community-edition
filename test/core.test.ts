import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Vault } from '../src/crypto.js';
import { toPgParams } from '../src/db.js';
import { createApp } from '../src/web/app.js';
import { utcToZonedInput, zonedToUtc } from '../src/time.js';
import { ctx, setup } from './helpers.js';

test('time zones: wall-clock times convert to the right instant, across DST', () => {
  assert.equal(new Date(zonedToUtc('2026-07-01T09:30', 'Europe/Paris')).toISOString(), '2026-07-01T07:30:00.000Z');
  assert.equal(new Date(zonedToUtc('2026-12-01T09:30', 'Europe/Paris')).toISOString(), '2026-12-01T08:30:00.000Z');
  assert.equal(new Date(zonedToUtc('2026-12-01T09:30', 'Atlantic/Canary')).toISOString(), '2026-12-01T09:30:00.000Z');
  assert.equal(new Date(zonedToUtc('2026-03-08T02:30', 'America/New_York')).toISOString(), '2026-03-08T07:30:00.000Z', 'gap moves forward');
  assert.equal(new Date(zonedToUtc('2026-11-01T01:30', 'America/New_York')).toISOString(), '2026-11-01T05:30:00.000Z', 'ambiguous picks first');
  assert.equal(utcToZonedInput(Date.parse('2026-07-01T07:30:00Z'), 'Europe/Paris'), '2026-07-01T09:30');
  assert.throws(() => zonedToUtc('tomorrow', 'UTC'));
  assert.throws(() => zonedToUtc('2026-01-01T00:00', 'Mars/Base'));
});

test('vault: round trip, and tampering is detected', () => {
  const v = new Vault(randomBytes(32));
  const sealed = v.encrypt({ a: 1 });
  assert.deepEqual(v.decrypt(sealed), { a: 1 });
  const parts = sealed.split('.');
  parts[3] = Buffer.from('tampered').toString('base64url');
  assert.throws(() => v.decrypt(parts.join('.')));
  assert.throws(() => new Vault(randomBytes(32)).decrypt(sealed), 'another key cannot decrypt');
  assert.equal(v.verify(v.sign('x')), 'x');
  assert.equal(v.verify(v.sign('x') + 'a'), null);
});

test('postgres placeholders are numbered in order', () => {
  assert.equal(toPgParams('a = ? AND b IN (?, ?)'), 'a = $1 AND b IN ($2, $3)');
});

test('config refuses weak setups', () => {
  assert.throws(() => loadConfig({ ADMIN_PASSWORD: 'long-enough-pass', ENCRYPTION_KEY: '' }), /ENCRYPTION_KEY/);
  assert.throws(() => loadConfig({ ADMIN_PASSWORD: 'short', ENCRYPTION_KEY: randomBytes(32).toString('base64') }), /ADMIN_PASSWORD/);
  const c = loadConfig({ ADMIN_PASSWORD: 'long-enough-pass', ENCRYPTION_KEY: randomBytes(32).toString('base64'), BASE_URL: 'https://post.example/' });
  assert.equal(c.baseUrl, 'https://post.example');
  assert.equal(c.secureCookies, true);
});

test('web: health is public, everything else needs a session and a CSRF token', async () => {
  const { store, vault } = await setup();
  const config = loadConfig({ ADMIN_PASSWORD: 'correct horse battery', ENCRYPTION_KEY: randomBytes(32).toString('base64') });
  const app = createApp({ config, store, vault, ctx });

  const health = await app.request('/healthz');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, database: 'sqlite', worker: true });
  assert.equal((await app.request('/')).status, 302);

  const bad = await app.request('/login', { method: 'POST', body: new URLSearchParams({ username: 'admin', password: 'wrong' }) });
  assert.equal(bad.status, 401);
  const ok = await app.request('/login', { method: 'POST', body: new URLSearchParams({ username: 'admin', password: 'correct horse battery' }) });
  assert.equal(ok.status, 302);
  const cookie = ok.headers.get('set-cookie')!.split(';')[0];
  assert.match(ok.headers.get('set-cookie')!, /HttpOnly/);

  const page = await app.request('/', { headers: { cookie } });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /utm_content=ui_footer/);
  const csrf = /name="_csrf" value="([^"]+)"/.exec(html)![1];

  const forged = await app.request('/posts', { method: 'POST', headers: { cookie }, body: new URLSearchParams({ text: 'x' }) });
  assert.equal(forged.status, 403);
  const empty = await app.request('/posts', { method: 'POST', headers: { cookie }, body: new URLSearchParams({ _csrf: csrf, text: 'x' }) });
  assert.equal(empty.status, 400, 'no account picked');
  const accounts = await app.request('/accounts', { headers: { cookie } });
  assert.match(await accounts.text(), /0 of 5/);
});
