import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bluesky, blueskyRecordKey, linkFacets } from '../src/networks/bluesky.js';
import { signGhostToken, wordpress } from '../src/networks/blogs.js';
import { mastodon } from '../src/networks/mastodon.js';
import { telegram } from '../src/networks/telegram.js';
import { stubFetch } from './helpers.js';

const BOT = '123456789:AAbbccddeeffgghhiijjkkllmmnnoopp_q';
const input = (text: string) => ({ text, idempotencyKey: 'delivery-1', options: {}, scheduledAt: Date.now() });
const ctxWith = (fetchImpl: typeof fetch) => ({ baseUrl: 'http://localhost:3000', env: {}, fetch: fetchImpl });

test('telegram: connect pins the numeric chat id and checks channel posting rights', async () => {
  const { impl } = stubFetch([
    ['/getMe', () => ({ status: 200, body: { ok: true, result: { id: 42, is_bot: true, username: 'qa_bot' } } })],
    ['/getChatMember', () => ({ status: 200, body: { ok: true, result: { status: 'administrator', can_post_messages: true } } })],
    ['/getChat', () => ({ status: 200, body: { ok: true, result: { id: -1001234567890, type: 'channel', title: 'QA' } } })],
  ]);
  const r = await telegram.connect!({ botToken: BOT, chatId: '@qa_channel' }, ctxWith(impl));
  assert.equal(r.externalId, '-1001234567890');
  assert.deepEqual(r.credentials, { botToken: BOT, chatId: '-1001234567890' });
  await assert.rejects(telegram.connect!({ botToken: 'nope', chatId: '-1001' }, ctxWith(impl)), /valid bot token/);
});

test('telegram: publish returns the message id and link', async () => {
  const { impl, seen } = stubFetch([
    ['/sendMessage', () => ({ status: 200, body: { ok: true, result: { message_id: 77, chat: { id: -1001234567890, type: 'channel' } } } })],
  ]);
  const r = await telegram.publish({ botToken: BOT, chatId: '-1001234567890' }, input('hi'), ctxWith(impl));
  assert.deepEqual(r, { ok: true, remoteId: '77', url: 'https://t.me/c/1234567890/77' });
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { chat_id: '-1001234567890', text: 'hi' });
});

test('telegram: rate limits retry, outages are uncertain, errors never contain the token', async () => {
  const limited = stubFetch([['/sendMessage', () => ({ status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 12 }, description: `bot${BOT}` } })]]);
  const r1 = await telegram.publish({ botToken: BOT, chatId: '-1001234567890' }, input('hi'), ctxWith(limited.impl));
  assert.equal(r1.ok, false);
  if (!r1.ok) { assert.equal(r1.retryable, true); assert.equal(r1.retryAfterSeconds, 12); assert.ok(!r1.error.includes(BOT)); }

  const down = stubFetch([['/sendMessage', () => ({ status: 502, body: 'bad gateway' })]]);
  const r2 = await telegram.publish({ botToken: BOT, chatId: '-1001234567890' }, input('hi'), ctxWith(down.impl));
  assert.equal(r2.ok, false);
  if (!r2.ok) { assert.equal(r2.deliveryUnknown, true); assert.ok(!r2.error.includes(BOT)); }

  const offline = (async () => { throw new Error(`connect failed https://api.telegram.org/bot${BOT}/sendMessage`); }) as unknown as typeof fetch;
  const r3 = await telegram.publish({ botToken: BOT, chatId: '-1001234567890' }, input('hi'), ctxWith(offline));
  assert.equal(r3.ok, false);
  if (!r3.ok) { assert.equal(r3.deliveryUnknown, true); assert.ok(!r3.error.includes(BOT)); }
});

test('telegram: caption limit applies when an image is attached', () => {
  assert.deepEqual(telegram.validate({ text: 'a'.repeat(2000), hasImage: false }), []);
  assert.equal(telegram.validate({ text: 'a'.repeat(2000), hasImage: true }).length, 1);
});

test('bluesky: link facets use UTF-8 byte offsets', () => {
  const [facet] = linkFacets('héllo https://example.com/x.');
  assert.deepEqual(facet.index, { byteStart: 7, byteEnd: 28 });
  assert.equal(facet.features[0].uri, 'https://example.com/x');
});

test('bluesky: record key is stable per delivery, so a retry finds the existing post', async () => {
  const did = 'did:plc:abcdefghijklmnopqrstuvwx';
  assert.equal(blueskyRecordKey(did, 'k'), blueskyRecordKey(did, 'k'));
  assert.notEqual(blueskyRecordKey(did, 'k'), blueskyRecordKey(did, 'k2'));
  const jwt = `x.${Buffer.from(JSON.stringify({ scope: 'com.atproto.appPass' })).toString('base64url')}.y`;
  const rkey = blueskyRecordKey(did, 'delivery-1');
  const { impl, seen } = stubFetch([
    ['createSession', () => ({ status: 200, body: { accessJwt: jwt, did, handle: 'qa.bsky.social' } })],
    ['getRecord', () => ({ status: 200, body: { uri: `at://${did}/app.bsky.feed.post/${rkey}` } })],
  ]);
  const r = await bluesky.publish({ identifier: 'qa.bsky.social', appPassword: 'aaaa-bbbb-cccc-dddd' }, input('hi'), ctxWith(impl));
  assert.deepEqual(r, { ok: true, remoteId: `at://${did}/app.bsky.feed.post/${rkey}`, url: `https://bsky.app/profile/${did}/post/${rkey}` });
  assert.ok(!seen.some(s => s.url.includes('createRecord')), 'no second record is created');
});

test('bluesky: counts graphemes, not code units', () => {
  assert.deepEqual(bluesky.validate({ text: '👍🏽'.repeat(300), hasImage: false }), []);
  assert.equal(bluesky.validate({ text: 'a'.repeat(301), hasImage: false }).length, 1);
});

test('mastodon: sends the idempotency key and the account visibility', async () => {
  const { impl, seen } = stubFetch([['/api/v1/statuses', () => ({ status: 200, body: { id: '1099', url: 'https://social.example/@qa/1099' } })]]);
  const r = await mastodon.publish({ origin: 'https://social.example', token: 'tok' }, { ...input('hi'), options: { visibility: 'unlisted' } }, ctxWith(impl));
  assert.deepEqual(r, { ok: true, remoteId: '1099', url: 'https://social.example/@qa/1099' });
  const headers = seen[0].init.headers as Record<string, string>;
  assert.equal(headers['Idempotency-Key'], 'delivery-1');
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { status: 'hi', visibility: 'unlisted' });
});

test('wordpress: first line is the title, status follows the account setting', async () => {
  const { impl, seen } = stubFetch([['/wp-json/wp/v2/posts', () => ({ status: 201, body: { id: 5, link: 'https://wp.example/?p=5' } })]]);
  const r = await wordpress.publish({ siteUrl: 'https://wp.example', username: 'u', appPassword: 'p' }, { ...input('My title\n\nBody <b>text</b>'), options: { status: 'draft' } }, ctxWith(impl));
  assert.deepEqual(r, { ok: true, remoteId: '5', url: 'https://wp.example/?p=5' });
  assert.deepEqual(JSON.parse(String(seen[0].init.body)), { title: 'My title', content: '<p>Body &lt;b&gt;text&lt;/b&gt;</p>', status: 'draft' });
});

test('ghost: admin token is a valid HS256 JWT with the key id', () => {
  const token = signGhostToken(`${'a'.repeat(24)}:${'b'.repeat(64)}`, 1_700_000_000);
  const [header, payload] = token.split('.').slice(0, 2).map(p => JSON.parse(Buffer.from(p, 'base64url').toString()));
  assert.deepEqual(header, { alg: 'HS256', typ: 'JWT', kid: 'a'.repeat(24) });
  assert.deepEqual(payload, { iat: 1_700_000_000, exp: 1_700_000_300, aud: '/admin/' });
});
