import { createHash, randomBytes } from 'node:crypto';
import { classifyFailure, request } from './http.js';
import { callbackUrl, commonValidate, Credentials, Ctx, Network, NetworkError, PublishResult } from './types.js';

/**
 * OAuth networks. Each self-hoster registers their own developer app and sets the
 * client id and secret in the environment. The callback URL is BASE_URL/connect/<id>/callback.
 * Ported from the TimeToPost providers (X, LinkedIn, Threads, Tumblr), text posts only.
 */

const REFRESH_MARGIN_MS = 5 * 60_000;

function env(ctx: Ctx, name: string): string {
  const v = ctx.env[name]?.trim();
  if (!v) throw new NetworkError(`${name} is not set. Add your developer app credentials to .env.`);
  return v;
}

function expiresAt(seconds: unknown): number | null {
  const n = Number(seconds);
  return Number.isFinite(n) && n > 0 ? Date.now() + n * 1000 : null;
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

// ---------------------------------------------------------------- X
async function xToken(ctx: Ctx, form: Record<string, string>): Promise<Credentials> {
  const id = env(ctx, 'X_CLIENT_ID');
  const secret = env(ctx, 'X_CLIENT_SECRET');
  const r = await request(ctx.fetch, 'https://api.x.com/2/oauth2/token', {
    headers: { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}` }, form: { client_id: id, ...form },
  });
  if (r.status !== 200 || typeof r.data?.access_token !== 'string') throw new NetworkError(`X authorization failed (HTTP ${r.status}). Connect the account again.`, r.status);
  return { accessToken: r.data.access_token, refreshToken: r.data.refresh_token || form.refresh_token, expiresAt: expiresAt(r.data.expires_in) };
}

export const x: Network = {
  id: 'x', label: 'X', kind: 'oauth', textLimit: 280, image: 'none',
  connectHelp: 'Create an app in the X developer portal with OAuth 2.0 (type: Web App), add the callback URL below, and set X_CLIENT_ID and X_CLIENT_SECRET.',
  envVars: ['X_CLIENT_ID', 'X_CLIENT_SECRET'],
  isConfigured: ctx => Boolean(ctx.env.X_CLIENT_ID && ctx.env.X_CLIENT_SECRET),
  validate({ text, hasImage }) { return commonValidate(text, hasImage, this); },
  oauthStart(state, ctx) {
    const { verifier, challenge } = pkce();
    const params = new URLSearchParams({
      response_type: 'code', client_id: env(ctx, 'X_CLIENT_ID'), redirect_uri: callbackUrl(ctx, 'x'),
      scope: 'tweet.read tweet.write users.read offline.access', state, code_challenge: challenge, code_challenge_method: 'S256',
    });
    return { url: `https://x.com/i/oauth2/authorize?${params}`, verifier };
  },
  async oauthCallback({ code, verifier }, ctx) {
    if (!verifier) throw new NetworkError('X authorization expired. Start again.');
    const creds = await xToken(ctx, { grant_type: 'authorization_code', code, redirect_uri: callbackUrl(ctx, 'x'), code_verifier: verifier });
    const me = await request(ctx.fetch, 'https://api.x.com/2/users/me', { headers: { Authorization: `Bearer ${creds.accessToken}` } });
    if (me.status !== 200 || !me.data?.data?.id) throw new NetworkError(`Could not read the X profile (HTTP ${me.status}).`, me.status);
    return { externalId: String(me.data.data.id), displayName: `@${me.data.data.username}`, credentials: creds };
  },
  async refresh(creds, ctx) {
    if (!creds.expiresAt || creds.expiresAt - Date.now() > REFRESH_MARGIN_MS) return null;
    if (!creds.refreshToken) throw new NetworkError('X access expired. Connect the account again.');
    return xToken(ctx, { grant_type: 'refresh_token', refresh_token: creds.refreshToken });
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    try {
      const r = await request(ctx.fetch, 'https://api.x.com/2/tweets', { headers: { Authorization: `Bearer ${creds.accessToken}` }, json: { text: input.text } });
      const id = r.data?.data?.id;
      if (r.status === 201 && typeof id === 'string') return { ok: true, remoteId: id, url: `https://x.com/i/web/status/${id}` };
      return classifyFailure(r.status, 'X', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'X did not confirm the post. Check the account before retrying.', deliveryUnknown: true }; }
  },
};

// ---------------------------------------------------------------- LinkedIn
export const linkedin: Network = {
  id: 'linkedin', label: 'LinkedIn', kind: 'oauth', textLimit: 3000, image: 'none',
  connectHelp: 'Create an app at developer.linkedin.com with the products "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn", add the callback URL, and set LINKEDIN_CLIENT_ID and LINKEDIN_CLIENT_SECRET. Tokens last 60 days; reconnect when they expire.',
  envVars: ['LINKEDIN_CLIENT_ID', 'LINKEDIN_CLIENT_SECRET'],
  isConfigured: ctx => Boolean(ctx.env.LINKEDIN_CLIENT_ID && ctx.env.LINKEDIN_CLIENT_SECRET),
  validate({ text, hasImage }) { return commonValidate(text, hasImage, this); },
  oauthStart(state, ctx) {
    const params = new URLSearchParams({ response_type: 'code', client_id: env(ctx, 'LINKEDIN_CLIENT_ID'), redirect_uri: callbackUrl(ctx, 'linkedin'), scope: 'openid profile w_member_social', state });
    return { url: `https://www.linkedin.com/oauth/v2/authorization?${params}` };
  },
  async oauthCallback({ code }, ctx) {
    const r = await request(ctx.fetch, 'https://www.linkedin.com/oauth/v2/accessToken', {
      form: { grant_type: 'authorization_code', code, client_id: env(ctx, 'LINKEDIN_CLIENT_ID'), client_secret: env(ctx, 'LINKEDIN_CLIENT_SECRET'), redirect_uri: callbackUrl(ctx, 'linkedin') },
    });
    if (r.status !== 200 || typeof r.data?.access_token !== 'string') throw new NetworkError('LinkedIn authorization failed. Connect the account again.', r.status);
    const accessToken = r.data.access_token;
    const me = await request(ctx.fetch, 'https://api.linkedin.com/v2/userinfo', { headers: { Authorization: `Bearer ${accessToken}` } });
    if (me.status !== 200 || typeof me.data?.sub !== 'string' || !/^[A-Za-z0-9_-]+$/.test(me.data.sub)) throw new NetworkError('Could not read the LinkedIn profile.', me.status);
    return { externalId: me.data.sub, displayName: me.data.name || 'LinkedIn member', credentials: { accessToken, personId: me.data.sub, expiresAt: expiresAt(r.data.expires_in) } };
  },
  async refresh(creds) {
    if (creds.expiresAt && creds.expiresAt < Date.now()) throw new NetworkError('LinkedIn access expired. Connect the account again.');
    return null;
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const version = ctx.env.LINKEDIN_API_VERSION || '202609';
    try {
      const r = await request(ctx.fetch, 'https://api.linkedin.com/rest/posts', {
        headers: { Authorization: `Bearer ${creds.accessToken}`, 'LinkedIn-Version': version, 'X-Restli-Protocol-Version': '2.0.0' },
        json: {
          author: `urn:li:person:${creds.personId}`,
          // Composer input is plain text, so LinkedIn "little text" markup characters are escaped.
          commentary: input.text.replace(/[\\|{}@\[\]()<>#*_~]/g, '\\$&'),
          visibility: 'PUBLIC',
          distribution: { feedDistribution: 'MAIN_FEED', targetEntities: [], thirdPartyDistributionChannels: [] },
          lifecycleState: 'PUBLISHED', isReshareDisabledByAuthor: false,
        },
      });
      if (r.status === 201) {
        const id = r.headers.get('x-restli-id') || r.data?.id;
        if (typeof id === 'string' && /^urn:li:(share|ugcPost):[A-Za-z0-9_-]+$/.test(id)) return { ok: true, remoteId: id, url: `https://www.linkedin.com/feed/update/${id}` };
        return { ok: false, error: 'LinkedIn accepted the post without a post id. Check your profile before retrying.', deliveryUnknown: true };
      }
      return classifyFailure(r.status, 'LinkedIn', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'LinkedIn did not confirm the post. Check your profile before retrying.', deliveryUnknown: true }; }
  },
};

// ---------------------------------------------------------------- Threads
const THREADS = 'https://graph.threads.net';

export const threads: Network = {
  id: 'threads', label: 'Threads', kind: 'oauth', textLimit: 500, image: 'none',
  connectHelp: 'Create a Meta app with the Threads API use case, add the callback URL as a redirect URI, and set THREADS_APP_ID and THREADS_APP_SECRET. Tokens are refreshed automatically.',
  envVars: ['THREADS_APP_ID', 'THREADS_APP_SECRET'],
  isConfigured: ctx => Boolean(ctx.env.THREADS_APP_ID && ctx.env.THREADS_APP_SECRET),
  validate({ text, hasImage }) { return commonValidate(text, hasImage, this); },
  oauthStart(state, ctx) {
    const params = new URLSearchParams({ client_id: env(ctx, 'THREADS_APP_ID'), redirect_uri: callbackUrl(ctx, 'threads'), scope: 'threads_basic,threads_content_publish', response_type: 'code', state });
    return { url: `https://threads.net/oauth/authorize?${params}` };
  },
  async oauthCallback({ code }, ctx) {
    const secret = env(ctx, 'THREADS_APP_SECRET');
    const short = await request(ctx.fetch, `${THREADS}/oauth/access_token`, {
      form: { client_id: env(ctx, 'THREADS_APP_ID'), client_secret: secret, grant_type: 'authorization_code', redirect_uri: callbackUrl(ctx, 'threads'), code },
    });
    if (short.status !== 200 || typeof short.data?.access_token !== 'string') throw new NetworkError('Threads authorization failed. Connect the account again.', short.status);
    const long = await request(ctx.fetch, `${THREADS}/access_token?${new URLSearchParams({ grant_type: 'th_exchange_token', client_secret: secret, access_token: short.data.access_token })}`);
    if (long.status !== 200 || typeof long.data?.access_token !== 'string') throw new NetworkError('Threads did not issue a long-lived token.', long.status);
    const me = await request(ctx.fetch, `${THREADS}/v1.0/me?fields=id,username`, { headers: { Authorization: `Bearer ${long.data.access_token}` } });
    if (me.status !== 200 || !me.data?.id) throw new NetworkError('Could not read the Threads profile.', me.status);
    return { externalId: String(me.data.id), displayName: `@${me.data.username}`, credentials: { accessToken: long.data.access_token, expiresAt: expiresAt(long.data.expires_in), refreshedAt: Date.now() } };
  },
  async refresh(creds, ctx) {
    // Long-lived tokens last 60 days and can be refreshed once they are 24 hours old.
    if (creds.expiresAt && creds.expiresAt < Date.now()) throw new NetworkError('Threads access expired. Connect the account again.');
    if (Date.now() - (creds.refreshedAt || 0) < 7 * 86_400_000) return null;
    const r = await request(ctx.fetch, `${THREADS}/refresh_access_token?${new URLSearchParams({ grant_type: 'th_refresh_token', access_token: creds.accessToken })}`);
    if (r.status !== 200 || typeof r.data?.access_token !== 'string') return null;
    return { accessToken: r.data.access_token, expiresAt: expiresAt(r.data.expires_in), refreshedAt: Date.now() };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const auth = { Authorization: `Bearer ${creds.accessToken}` };
    const container = await request(ctx.fetch, `${THREADS}/v1.0/me/threads`, { headers: auth, form: { media_type: 'TEXT', text: input.text } }).catch(() => null);
    if (!container || container.status !== 200 || !container.data?.id) {
      // No post exists until threads_publish, so container failures are safe to retry.
      const status = container?.status ?? 0;
      return { ...classifyFailure(status, 'Threads'), deliveryUnknown: false, retryable: status === 0 || status === 429 || status >= 500 };
    }
    try {
      const r = await request(ctx.fetch, `${THREADS}/v1.0/me/threads_publish`, { headers: auth, form: { creation_id: String(container.data.id) } });
      if (r.status !== 200 || !r.data?.id) return classifyFailure(r.status, 'Threads', r.headers.get('retry-after'));
      const link = await request(ctx.fetch, `${THREADS}/v1.0/${r.data.id}?fields=permalink`, { headers: auth }).catch(() => null);
      return { ok: true, remoteId: String(r.data.id), url: typeof link?.data?.permalink === 'string' ? link.data.permalink : undefined };
    } catch { return { ok: false, error: 'Threads did not confirm the post. Check the account before retrying.', deliveryUnknown: true }; }
  },
};

// ---------------------------------------------------------------- Tumblr
async function tumblrToken(ctx: Ctx, form: Record<string, string>): Promise<Credentials> {
  const r = await request(ctx.fetch, 'https://api.tumblr.com/v2/oauth2/token', { form: { client_id: env(ctx, 'TUMBLR_CLIENT_ID'), client_secret: env(ctx, 'TUMBLR_CLIENT_SECRET'), ...form } });
  if (r.status !== 200 || typeof r.data?.access_token !== 'string') throw new NetworkError('Tumblr authorization failed. Connect the account again.', r.status);
  return { accessToken: r.data.access_token, refreshToken: r.data.refresh_token || form.refresh_token, expiresAt: expiresAt(r.data.expires_in) };
}

export const tumblr: Network = {
  id: 'tumblr', label: 'Tumblr', kind: 'oauth', textLimit: 10_000, image: 'none',
  connectHelp: 'Register an app at tumblr.com/oauth/apps, set the OAuth2 redirect URL to the callback URL below, and set TUMBLR_CLIENT_ID and TUMBLR_CLIENT_SECRET. Posts go to your primary blog.',
  envVars: ['TUMBLR_CLIENT_ID', 'TUMBLR_CLIENT_SECRET'],
  isConfigured: ctx => Boolean(ctx.env.TUMBLR_CLIENT_ID && ctx.env.TUMBLR_CLIENT_SECRET),
  validate({ text, hasImage }) { return commonValidate(text, hasImage, this); },
  oauthStart(state, ctx) {
    const params = new URLSearchParams({ client_id: env(ctx, 'TUMBLR_CLIENT_ID'), redirect_uri: callbackUrl(ctx, 'tumblr'), response_type: 'code', scope: 'basic write offline_access', state });
    return { url: `https://www.tumblr.com/oauth2/authorize?${params}` };
  },
  async oauthCallback({ code }, ctx) {
    const creds = await tumblrToken(ctx, { grant_type: 'authorization_code', code, redirect_uri: callbackUrl(ctx, 'tumblr') });
    const info = await request(ctx.fetch, 'https://api.tumblr.com/v2/user/info', { headers: { Authorization: `Bearer ${creds.accessToken}` } });
    const blogs = info.data?.response?.user?.blogs;
    const blog = Array.isArray(blogs) ? blogs.find((b: any) => b.primary === true) : undefined;
    if (!blog?.uuid || !/^[a-zA-Z0-9-]+$/.test(blog.name || '')) throw new NetworkError('Tumblr did not return a primary blog.');
    return { externalId: blog.uuid, displayName: blog.title || blog.name, credentials: { ...creds, blogId: blog.uuid, blogName: blog.name } };
  },
  async refresh(creds, ctx) {
    if (!creds.expiresAt || creds.expiresAt - Date.now() > REFRESH_MARGIN_MS) return null;
    const next = await tumblrToken(ctx, { grant_type: 'refresh_token', refresh_token: creds.refreshToken });
    return { ...creds, ...next };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    try {
      const r = await request(ctx.fetch, `https://api.tumblr.com/v2/blog/${encodeURIComponent(creds.blogId)}/posts`, {
        headers: { Authorization: `Bearer ${creds.accessToken}` },
        json: { content: [{ type: 'text', text: input.text }], state: 'published' },
      });
      const id = r.data?.response?.id;
      if (r.status === 201 && typeof id === 'string' && /^\d+$/.test(id)) return { ok: true, remoteId: id, url: `https://www.tumblr.com/${creds.blogName}/${id}` };
      return classifyFailure(r.status, 'Tumblr', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'Tumblr did not confirm the post. Check your blog before retrying.', deliveryUnknown: true }; }
  },
};
