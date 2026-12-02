import { createHash, createHmac } from 'node:crypto';
import { classifyFailure, request } from './http.js';
import { commonValidate, Network, NetworkError, PublishResult, textToHtml, titleAndBody } from './types.js';

/**
 * Article networks. The first line of the post is the title, the rest is the body.
 * Ported from the TimeToPost providers (DEV, Write.as, Ghost, WordPress).
 */

function siteUrl(value: unknown, label: string, allowHttp: boolean): string {
  if (typeof value !== 'string' || !value.trim()) throw new NetworkError(`Enter the ${label} site address.`);
  const raw = value.trim();
  const url = new URL(raw.includes('://') ? raw : `https://${raw}`);
  if (!(url.protocol === 'https:' || (allowHttp && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw new NetworkError(`Use the HTTPS address of your ${label} site, without credentials or query.`);
  }
  return url.toString().replace(/\/+$/, '');
}

const allowHttp = (env: NodeJS.ProcessEnv) => env.ALLOW_HTTP_SITES === 'true';
const STATUS_OPTIONS = [{ value: 'publish', label: 'Publish' }, { value: 'draft', label: 'Save as draft' }];

function articleValidate(label: string, limit: number) {
  return function (this: Network, { text, hasImage }: { text: string; hasImage: boolean }) {
    const errors = commonValidate(text, hasImage, { label, textLimit: limit, image: 'none' });
    if (text.trim() && !titleAndBody(text).title) errors.push(`${label} needs a title on the first line.`);
    return errors;
  };
}

// ---------------------------------------------------------------- DEV (Forem)
export const devto: Network = {
  id: 'devto', label: 'DEV', kind: 'token', textLimit: 100_000, image: 'none',
  connectHelp: 'Create an API key at dev.to, Settings, Extensions, DEV Community API Keys. First line of a post is the article title.',
  fields: [{ name: 'apiKey', label: 'API key', type: 'password' }],
  validate(input) {
    const errors = articleValidate('DEV', 100_000).call(this, input);
    const { title, body } = titleAndBody(input.text);
    if (title.length > 128) errors.push('DEV titles allow 128 characters.');
    if (!body || body === title) errors.push('Write the DEV article body below the title.');
    if (/^---(?:\s|$)/.test(body)) errors.push('Remove YAML front matter from the DEV body.');
    return errors;
  },
  async connect(input, ctx) {
    const apiKey = (input.apiKey || '').trim();
    if (!apiKey || /\s/.test(apiKey)) throw new NetworkError('Enter a valid DEV API key.');
    const r = await request(ctx.fetch, 'https://dev.to/api/users/me', { headers: { 'api-key': apiKey, Accept: 'application/vnd.forem.api-v1+json' } });
    if (r.status !== 200 || !Number.isSafeInteger(r.data?.id)) throw new NetworkError(r.status === 401 ? 'DEV rejected the API key.' : `Could not verify the DEV key (HTTP ${r.status}).`, r.status);
    return { externalId: String(r.data.id), displayName: `@${r.data.username}`, credentials: { apiKey } };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const { title, body } = titleAndBody(input.text);
    try {
      const r = await request(ctx.fetch, 'https://dev.to/api/articles', {
        headers: { 'api-key': creds.apiKey, Accept: 'application/vnd.forem.api-v1+json' },
        json: { article: { title, body_markdown: body, published: input.options.status !== 'draft' } },
      });
      if ((r.status === 200 || r.status === 201) && Number.isSafeInteger(r.data?.id)) return { ok: true, remoteId: String(r.data.id), url: r.data.url };
      return classifyFailure(r.status, 'DEV', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'DEV did not confirm the article. Check your dashboard before retrying.', deliveryUnknown: true }; }
  },
};

// ---------------------------------------------------------------- Write.as / WriteFreely
export const writeas: Network = {
  id: 'writeas', label: 'Write.as', kind: 'token', textLimit: 100_000, image: 'none',
  connectHelp: 'Works with Write.as and WriteFreely. Sign in with your username and password once; only the access token is stored.',
  fields: [
    { name: 'instance', label: 'Instance', type: 'url', optional: true, placeholder: 'https://write.as' },
    { name: 'alias', label: 'Username' },
    { name: 'password', label: 'Password', type: 'password' },
    { name: 'collection', label: 'Blog alias', optional: true, help: 'Leave empty to use your first blog.' },
  ],
  validate({ text, hasImage }) { return commonValidate(text, hasImage, this); },
  async connect(input, ctx) {
    const instance = input.instance?.trim() ? siteUrl(input.instance, 'Write.as', allowHttp(ctx.env)) : 'https://write.as';
    const login = await request(ctx.fetch, `${instance}/api/auth/login`, { json: { alias: (input.alias || '').trim(), pass: input.password || '' } });
    const token = login.data?.data?.access_token;
    if (login.status !== 200 || typeof token !== 'string') throw new NetworkError('Write.as rejected the username or password.', login.status);
    const cols = await request(ctx.fetch, `${instance}/api/me/collections`, { headers: { Authorization: `Token ${token}` } });
    const list: any[] = Array.isArray(cols.data?.data) ? cols.data.data : [];
    const wanted = (input.collection || '').trim().toLowerCase();
    const blog = wanted ? list.find(c => String(c.alias).toLowerCase() === wanted) : list[0];
    if (!blog?.alias) throw new NetworkError('No matching blog found on this account.');
    return {
      externalId: createHash('sha256').update(`${instance}|${String(blog.alias).toLowerCase()}`).digest('hex'),
      displayName: `${blog.title || blog.alias} (${new URL(instance).host})`,
      credentials: { instance, token, collection: blog.alias, blogUrl: typeof blog.url === 'string' ? blog.url : `${instance}/${blog.alias}/` },
    };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const trimmed = input.text.trim();
    const newline = trimmed.search(/\r?\n/);
    const payload = newline > 0
      ? { title: trimmed.slice(0, newline).replace(/^#{1,6}\s+/, '').trim(), body: trimmed.slice(newline).trim() }
      : { body: trimmed };
    try {
      const r = await request(ctx.fetch, `${creds.instance}/api/collections/${encodeURIComponent(creds.collection)}/posts`, {
        headers: { Authorization: `Token ${creds.token}` }, json: { ...payload, font: 'serif' },
      });
      const post = r.data?.data;
      if ((r.status === 200 || r.status === 201) && typeof post?.id === 'string') {
        const base = String(creds.blogUrl).endsWith('/') ? creds.blogUrl : `${creds.blogUrl}/`;
        return { ok: true, remoteId: post.id, url: post.slug ? `${base}${encodeURIComponent(post.slug)}` : `${creds.instance}/${post.id}` };
      }
      return classifyFailure(r.status, 'Write.as', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'Write.as did not confirm publication. Check your blog before retrying.', deliveryUnknown: true }; }
  },
};

// ---------------------------------------------------------------- Ghost
const GHOST_KEY = /^([0-9a-f]{24}):([0-9a-f]{64})$/i;

export function signGhostToken(adminKey: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const match = GHOST_KEY.exec(adminKey.trim());
  if (!match) throw new NetworkError('Use a Ghost Admin API key in the form id:secret.');
  const [, id, secret] = match;
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const unsigned = `${enc({ alg: 'HS256', typ: 'JWT', kid: id })}.${enc({ iat: nowSeconds, exp: nowSeconds + 300, aud: '/admin/' })}`;
  return `${unsigned}.${createHmac('sha256', Buffer.from(secret, 'hex')).update(unsigned).digest('base64url')}`;
}

export const ghost: Network = {
  id: 'ghost', label: 'Ghost', kind: 'token', textLimit: 100_000, image: 'none',
  connectHelp: 'In Ghost Admin go to Settings, Integrations, Add custom integration, then paste the Admin API key and your site URL.',
  fields: [
    { name: 'siteUrl', label: 'Site URL', type: 'url', placeholder: 'https://blog.example.com' },
    { name: 'adminKey', label: 'Admin API key', type: 'password', placeholder: 'id:secret' },
    { name: 'status', label: 'New posts', type: 'select', options: STATUS_OPTIONS },
  ],
  validate: articleValidate('Ghost', 100_000),
  async connect(input, ctx) {
    const url = siteUrl(input.siteUrl, 'Ghost', allowHttp(ctx.env)).replace(/\/ghost(?:\/.*)?$/, '');
    const adminKey = (input.adminKey || '').trim();
    const r = await request(ctx.fetch, `${url}/ghost/api/admin/site/`, { headers: { Authorization: `Ghost ${signGhostToken(adminKey)}`, 'Accept-Version': 'v5.0' } });
    if (r.status !== 200 || typeof r.data?.site?.title !== 'string') throw new NetworkError(`Could not verify the Ghost site (HTTP ${r.status}).`, r.status);
    const check = await request(ctx.fetch, `${url}/ghost/api/admin/posts/?limit=1&fields=id`, { headers: { Authorization: `Ghost ${signGhostToken(adminKey)}`, 'Accept-Version': 'v5.0' } });
    if (check.status !== 200) throw new NetworkError('Ghost rejected the Admin API key.', check.status);
    return {
      externalId: createHash('sha256').update(url).digest('hex'),
      displayName: `${r.data.site.title} (${new URL(url).host})`,
      credentials: { siteUrl: url, adminKey },
      options: { status: input.status === 'draft' ? 'draft' : 'publish' },
    };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const { title, body } = titleAndBody(input.text);
    const status = input.options.status === 'draft' ? 'draft' : 'published';
    try {
      const r = await request(ctx.fetch, `${creds.siteUrl}/ghost/api/admin/posts/?source=html`, {
        headers: { Authorization: `Ghost ${signGhostToken(creds.adminKey)}`, 'Accept-Version': 'v5.0' },
        json: { posts: [{ title, html: textToHtml(body), status }] },
      });
      const created = r.data?.posts?.[0];
      if ((r.status === 200 || r.status === 201) && created?.id) return { ok: true, remoteId: String(created.id), url: created.url };
      return classifyFailure(r.status, 'Ghost', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'Ghost did not confirm the post. Check the site before retrying.', deliveryUnknown: true }; }
  },
};

// ---------------------------------------------------------------- WordPress (application passwords)
export const wordpress: Network = {
  id: 'wordpress', label: 'WordPress', kind: 'token', textLimit: 100_000, image: 'none',
  connectHelp: 'Self-hosted WordPress 5.6 or newer. In WordPress go to Users, Profile, Application Passwords, create one and paste it with your username.',
  fields: [
    { name: 'siteUrl', label: 'Site URL', type: 'url', placeholder: 'https://example.com' },
    { name: 'username', label: 'Username' },
    { name: 'appPassword', label: 'Application password', type: 'password' },
    { name: 'status', label: 'New posts', type: 'select', options: STATUS_OPTIONS },
  ],
  validate: articleValidate('WordPress', 100_000),
  async connect(input, ctx) {
    const url = siteUrl(input.siteUrl, 'WordPress', allowHttp(ctx.env));
    const username = (input.username || '').trim();
    const appPassword = (input.appPassword || '').trim();
    if (!username || username.includes(':') || !appPassword) throw new NetworkError('Enter the WordPress username and application password.');
    const auth = `Basic ${Buffer.from(`${username}:${appPassword}`).toString('base64')}`;
    const r = await request(ctx.fetch, `${url}/wp-json/wp/v2/users/me?context=edit`, { headers: { Authorization: auth }, timeoutMs: 15_000 });
    if (r.status === 401 || r.status === 403) throw new NetworkError('WordPress rejected the username or application password.', r.status);
    if (r.status !== 200 || !Number.isSafeInteger(r.data?.id)) throw new NetworkError(`Could not reach the WordPress REST API (HTTP ${r.status}).`, r.status);
    if (!r.data.capabilities?.edit_posts || !r.data.capabilities?.publish_posts) throw new NetworkError('This WordPress user needs permission to publish posts.');
    return {
      externalId: createHash('sha256').update(`${url}:${r.data.id}`).digest('hex'),
      displayName: `${r.data.name || r.data.slug} (${new URL(url).host})`,
      credentials: { siteUrl: url, username, appPassword },
      options: { status: input.status === 'draft' ? 'draft' : 'publish' },
    };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const { title, body } = titleAndBody(input.text);
    const status = input.options.status === 'draft' ? 'draft' : 'publish';
    const auth = `Basic ${Buffer.from(`${creds.username}:${creds.appPassword}`).toString('base64')}`;
    try {
      const r = await request(ctx.fetch, `${creds.siteUrl}/wp-json/wp/v2/posts`, { headers: { Authorization: auth }, json: { title, content: textToHtml(body), status } });
      if (r.status === 201 && Number.isSafeInteger(r.data?.id) && r.data.id > 0) return { ok: true, remoteId: String(r.data.id), url: r.data.link };
      if (r.status === 200 || r.status === 201) return { ok: false, error: 'WordPress did not return a post id. Check the site before retrying.', deliveryUnknown: true };
      return classifyFailure(r.status, 'WordPress', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'WordPress did not confirm the post. Check the site before retrying.', deliveryUnknown: true }; }
  },
};
