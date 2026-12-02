import { createHash } from 'node:crypto';
import { classifyFailure, request } from './http.js';
import { commonValidate, Network, NetworkError, PublishResult } from './types.js';

/**
 * Mastodon and Pixelfed share the Mastodon client API. One connection = one account
 * on one instance, with an access token the owner creates in the instance settings.
 * Ported from the TimeToPost providers. Additions: Idempotency-Key on statuses and
 * single image upload for Mastodon.
 */
export function normalizeOrigin(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new NetworkError('Enter the instance address, for example mastodon.social.');
  const raw = value.trim();
  const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  if (url.protocol !== 'https:' || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new NetworkError('Use the HTTPS address of the instance only, without a path.');
  }
  return url.origin;
}

const VISIBILITY = [
  { value: 'public', label: 'Public' },
  { value: 'unlisted', label: 'Unlisted' },
  { value: 'private', label: 'Followers only' },
];

function makeNetwork(id: 'mastodon' | 'pixelfed', label: string, textLimit: number, image: 'optional' | 'required', mediaPath: string): Network {
  return {
    id, label, kind: 'token', textLimit, image,
    connectHelp: id === 'mastodon'
      ? 'In your instance go to Preferences, Development, New application. Give it the write:statuses and write:media scopes, then paste the access token.'
      : 'In Pixelfed go to Settings, Applications, Personal access tokens. Create one with write access, then paste it here.',
    fields: [
      { name: 'instance', label: 'Instance', placeholder: id === 'mastodon' ? 'mastodon.social' : 'pixelfed.social' },
      { name: 'token', label: 'Access token', type: 'password' },
      { name: 'visibility', label: 'Default visibility', type: 'select', options: VISIBILITY },
    ],
    validate({ text, hasImage }) { return commonValidate(text, hasImage, this); },
    async connect(input, ctx) {
      const origin = normalizeOrigin(input.instance);
      const token = (input.token || '').trim();
      if (!/^[\x21-\x7e]{8,4096}$/.test(token)) throw new NetworkError('Enter a valid access token.');
      const visibility = VISIBILITY.some(v => v.value === input.visibility) ? input.visibility : 'public';
      const r = await request(ctx.fetch, `${origin}/api/v1/accounts/verify_credentials`, { headers: { Authorization: `Bearer ${token}` }, timeoutMs: 15_000 });
      if (r.status === 401 || r.status === 403) throw new NetworkError(`${label} rejected the access token.`, r.status);
      const accountId = r.data?.id != null ? String(r.data.id) : '';
      if (r.status !== 200 || !accountId || typeof r.data?.acct !== 'string') throw new NetworkError(`Could not verify the ${label} account (HTTP ${r.status}).`, r.status);
      const acct = r.data.acct.includes('@') ? r.data.acct : `${r.data.acct}@${new URL(origin).hostname}`;
      return {
        externalId: createHash('sha256').update(`${origin}:${accountId}`).digest('hex'),
        displayName: `@${acct}`,
        credentials: { origin, token },
        options: { visibility },
      };
    },
    async publish(creds, input, ctx): Promise<PublishResult> {
      const auth = { Authorization: `Bearer ${creds.token}` };
      const mediaIds: string[] = [];
      if (input.image) {
        const form = new FormData();
        form.set('file', new Blob([new Uint8Array(input.image.bytes)], { type: input.image.mime }), 'image');
        let up;
        try { up = await request(ctx.fetch, `${creds.origin}${mediaPath}`, { headers: auth, body: form, timeoutMs: 60_000 }); }
        catch { return { ok: false, error: `${label} image upload could not reach the instance.`, retryable: true }; }
        if ((up.status !== 200 && up.status !== 202) || up.data?.id == null) {
          return { ...classifyFailure(up.status, `${label} image upload`), deliveryUnknown: false, retryable: up.status === 429 || up.status >= 500 };
        }
        mediaIds.push(String(up.data.id));
      }
      const visibility = String(input.options.visibility || 'public');
      try {
        const r = await request(ctx.fetch, `${creds.origin}/api/v1/statuses`, {
          // Mastodon keeps Idempotency-Key for an hour: a retried request returns the same status.
          headers: { ...auth, 'Idempotency-Key': input.idempotencyKey },
          json: { status: input.text, visibility, ...(mediaIds.length ? { media_ids: mediaIds } : {}) },
          timeoutMs: 30_000,
        });
        if (r.status === 200 && r.data?.id != null) return { ok: true, remoteId: String(r.data.id), url: typeof r.data.url === 'string' ? r.data.url : undefined };
        if (r.status === 200) return { ok: false, error: `${label} did not return a complete status. Check the account before retrying.`, deliveryUnknown: true };
        return classifyFailure(r.status, label, r.headers.get('retry-after'));
      } catch {
        return { ok: false, error: `${label} publish could not be confirmed. Check the account before retrying.`, deliveryUnknown: true };
      }
    },
  };
}

export const mastodon = makeNetwork('mastodon', 'Mastodon', 500, 'optional', '/api/v2/media');
export const pixelfed = makeNetwork('pixelfed', 'Pixelfed', 500, 'required', '/api/v1/media');
