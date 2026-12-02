import { createHash } from 'node:crypto';
import { classifyFailure, request } from './http.js';
import { commonValidate, graphemes, Network, NetworkError, PublishResult } from './types.js';

/**
 * Bluesky (AT Protocol) with an app password. Ported from the TimeToPost provider:
 * byte-based link facets, deterministic record keys (no duplicates on retry),
 * app-password scope check. Change: the app password is stored (encrypted) and a
 * fresh session is created per publish, and a custom PDS can be used.
 */
const MAX_IMAGE_BYTES = 2_000_000;

function serviceOrigin(raw: string | undefined): string {
  const url = new URL((raw || 'https://bsky.social').trim());
  if (url.protocol !== 'https:' || url.username || url.password) throw new NetworkError('The Bluesky service must be an HTTPS URL.');
  return url.origin;
}

/** UTF-8 byte ranges, never JavaScript string offsets. */
export function linkFacets(text: string) {
  return [...text.matchAll(/https?:\/\/[^\s<>]+/gu)].map(match => {
    const uri = match[0].replace(/[.,!?;:]+$/, '');
    const byteStart = Buffer.byteLength(text.slice(0, match.index));
    return { index: { byteStart, byteEnd: byteStart + Buffer.byteLength(uri) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri }] };
  });
}

/** TID-shaped record key derived from the delivery id, so a retried write reuses it. */
export function blueskyRecordKey(did: string, key: string): string {
  let value = createHash('sha256').update(`${did}:${key}`).digest().readBigUInt64BE() & ((1n << 63n) - 1n);
  const alphabet = '234567abcdefghijklmnopqrstuvwxyz';
  let rkey = '';
  for (let i = 0; i < 13; i++) { rkey = alphabet[Number(value & 31n)] + rkey; value >>= 5n; }
  return rkey;
}

interface Session { accessJwt: string; did: string; handle: string; pds: string }

async function createSession(fetchImpl: typeof fetch, service: string, identifier: string, password: string): Promise<Session> {
  const r = await request(fetchImpl, `${service}/xrpc/com.atproto.server.createSession`, { json: { identifier, password } });
  if (r.status === 401) throw new NetworkError('Bluesky rejected the handle or app password.', 401);
  if (r.status === 429) throw new NetworkError('Bluesky rate limit reached. Wait before trying again.', 429);
  if (r.status !== 200 || typeof r.data?.accessJwt !== 'string' || typeof r.data?.did !== 'string') throw new NetworkError(`Bluesky sign-in failed (HTTP ${r.status}).`, r.status);
  if (r.data.active === false) throw new NetworkError('Bluesky reports this account is inactive.');
  let scope = '';
  try { scope = JSON.parse(Buffer.from(r.data.accessJwt.split('.')[1], 'base64url').toString()).scope; } catch { /* checked below */ }
  if (scope !== 'com.atproto.appPass') throw new NetworkError('Use a Bluesky app password (Settings, Privacy and security, App passwords) with direct messages off.');
  const pdsRaw = r.data.didDoc?.service?.find((s: any) => s.id === '#atproto_pds' || s.id === `${r.data.did}#atproto_pds`)?.serviceEndpoint;
  let pds = service;
  if (typeof pdsRaw === 'string') { const u = new URL(pdsRaw); if (u.protocol === 'https:') pds = u.origin; }
  return { accessJwt: r.data.accessJwt, did: r.data.did, handle: r.data.handle, pds };
}

export const bluesky: Network = {
  id: 'bluesky',
  label: 'Bluesky',
  kind: 'token',
  connectHelp: 'Create an app password in Bluesky (Settings, Privacy and security, App passwords). Leave direct message access off.',
  textLimit: 300,
  image: 'optional',
  idempotent: true,
  fields: [
    { name: 'identifier', label: 'Handle', placeholder: 'you.bsky.social' },
    { name: 'appPassword', label: 'App password', type: 'password', placeholder: 'xxxx-xxxx-xxxx-xxxx' },
    { name: 'service', label: 'Service URL', type: 'url', optional: true, placeholder: 'https://bsky.social', help: 'Only change this if your account lives on another PDS.' },
  ],
  validate({ text, hasImage }) {
    const errors = commonValidate(text, hasImage, this, graphemes);
    if (Buffer.byteLength(text, 'utf8') > 3000) errors.push('Bluesky allows 3,000 bytes of text.');
    return errors;
  },
  async connect(input, ctx) {
    const identifier = (input.identifier || '').trim().replace(/^@/, '');
    const appPassword = (input.appPassword || '').trim();
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(identifier) && !identifier.startsWith('did:')) throw new NetworkError('Enter your Bluesky handle, for example you.bsky.social.');
    if (!/^[a-z0-9]{4}(?:-[a-z0-9]{4}){3}$/i.test(appPassword)) throw new NetworkError('Enter an app password in the form xxxx-xxxx-xxxx-xxxx, not your account password.');
    const service = serviceOrigin(input.service);
    const session = await createSession(ctx.fetch, service, identifier, appPassword);
    return { externalId: session.did, displayName: `@${session.handle}`, credentials: { identifier, appPassword, service } };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    let session: Session;
    try { session = await createSession(ctx.fetch, serviceOrigin(creds.service), creds.identifier, creds.appPassword); }
    catch (e) {
      const status = e instanceof NetworkError ? e.status : 0;
      // Nothing was posted yet, so outages and rate limits are safe to retry.
      return { ok: false, error: e instanceof Error ? e.message : 'Bluesky sign-in failed.', retryable: status === 0 || status === 429 || status >= 500 };
    }
    const auth = { Authorization: `Bearer ${session.accessJwt}` };
    const rkey = blueskyRecordKey(session.did, input.idempotencyKey);
    const prefix = `at://${session.did}/app.bsky.feed.post/`;
    const postUrl = (key: string) => `https://bsky.app/profile/${session.did}/post/${key}`;
    try {
      const existing = await request(ctx.fetch, `${session.pds}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(session.did)}&collection=app.bsky.feed.post&rkey=${rkey}`, { headers: auth });
      if (existing.status === 200 && existing.data?.uri === `${prefix}${rkey}`) return { ok: true, remoteId: existing.data.uri, url: postUrl(rkey) };

      let embed: unknown;
      if (input.image) {
        if (input.image.bytes.length > MAX_IMAGE_BYTES || !['image/jpeg', 'image/png', 'image/webp'].includes(input.image.mime)) {
          return { ok: false, error: 'Bluesky needs a JPEG, PNG or WebP image of at most 2 MB.' };
        }
        const up = await request(ctx.fetch, `${session.pds}/xrpc/com.atproto.repo.uploadBlob`, {
          headers: { ...auth, 'Content-Type': input.image.mime }, body: new Uint8Array(input.image.bytes),
        });
        if (up.status !== 200 || up.data?.blob?.$type !== 'blob') return { ...classifyFailure(up.status, 'Bluesky image upload'), deliveryUnknown: false, retryable: up.status === 429 || up.status >= 500 };
        embed = { $type: 'app.bsky.embed.images', images: [{ alt: '', image: up.data.blob }] };
      }
      const created = await request(ctx.fetch, `${session.pds}/xrpc/com.atproto.repo.createRecord`, {
        headers: auth,
        json: {
          repo: session.did, collection: 'app.bsky.feed.post', rkey,
          record: { $type: 'app.bsky.feed.post', text: input.text, createdAt: new Date().toISOString(), facets: linkFacets(input.text), ...(embed ? { embed } : {}) },
        },
      });
      if (created.status === 200 && typeof created.data?.uri === 'string' && created.data.uri.startsWith(prefix)) {
        return { ok: true, remoteId: created.data.uri, url: postUrl(created.data.uri.slice(prefix.length)) };
      }
      // The record key is fixed, so a retry can never create a second post.
      const failure = classifyFailure(created.status, 'Bluesky', created.headers.get('retry-after'));
      return { ...failure, deliveryUnknown: false, retryable: created.status === 0 || created.status === 429 || created.status >= 500 };
    } catch {
      return { ok: false, error: 'Bluesky could not be reached. It will retry.', retryable: true };
    }
  },
};
