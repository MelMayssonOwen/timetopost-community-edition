import { createHmac } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import type { Config } from '../config.js';
import { randomToken, safeEqual, type Vault } from '../crypto.js';
import { getNetwork } from '../networks/index.js';
import { NetworkError, type Ctx } from '../networks/types.js';
import type { Worker } from '../scheduler.js';
import { AccountLimitError, type Store } from '../store.js';
import { isValidTimezone, zonedToUtc } from '../time.js';
import { accountsPage, layout, loginPage, postPage, queuePage } from './views.js';

const SESSION_COOKIE = 'ttp_session';
const OAUTH_COOKIE = 'ttp_oauth';
const SESSION_DAYS = 14;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

interface Deps { config: Config; store: Store; vault: Vault; ctx: Ctx; worker?: Worker }

/** Friendly message for errors shown in the UI. Only our own messages are shown verbatim. */
function userMessage(error: unknown): string {
  if (error instanceof NetworkError || error instanceof AccountLimitError) return error.message;
  return 'Something went wrong. Check the server logs.';
}

export function createApp({ config, store, vault, ctx, worker }: Deps) {
  const app = new Hono();
  const loginAttempts = new Map<string, { n: number; reset: number }>();

  const cookieOpts = { httpOnly: true, sameSite: 'Lax' as const, secure: config.secureCookies, path: '/' };
  const sessionOf = (c: Context): string | null => {
    const raw = vault.verify(getCookie(c, SESSION_COOKIE));
    if (!raw) return null;
    try { const s = JSON.parse(raw); return s.exp > Date.now() ? raw : null; } catch { return null; }
  };
  const csrfFor = (session: string) => createHmac('sha256', vault.sessionKey).update(`csrf:${session}`).digest('base64url');

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Frame-Options', 'DENY');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
  });

  // ---------------------------------------------------------------- public routes
  app.get('/healthz', async c => {
    try {
      await store.db.get('SELECT 1 AS ok');
      return c.json({ ok: true, database: store.db.kind, worker: config.worker });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  app.get('/media/:id', async c => {
    const id = c.req.param('id');
    if (!/^[0-9a-f-]{36}$/.test(id)) return c.notFound();
    const media = await store.getMedia(id);
    if (!media) return c.notFound();
    return c.body(new Uint8Array(media.bytes), 200, { 'Content-Type': media.mime, 'Cache-Control': 'public, max-age=86400' });
  });

  app.get('/login', c => (sessionOf(c) ? c.redirect('/') : c.html(loginPage())));

  app.post('/login', async c => {
    const ip = c.req.header('x-forwarded-for')?.split(',')[0].trim() || 'local';
    const now = Date.now();
    const entry = loginAttempts.get(ip);
    if (entry && entry.reset > now && entry.n >= 10) return c.html(loginPage('Too many attempts. Try again in 15 minutes.'), 429);
    const body = await c.req.parseBody();
    const ok = safeEqual(String(body.username || ''), config.adminUser) && safeEqual(String(body.password || ''), config.adminPassword);
    if (!ok) {
      loginAttempts.set(ip, { n: (entry && entry.reset > now ? entry.n : 0) + 1, reset: entry && entry.reset > now ? entry.reset : now + 15 * 60_000 });
      return c.html(loginPage('Wrong username or password.'), 401);
    }
    loginAttempts.delete(ip);
    const session = JSON.stringify({ sid: randomToken(), exp: now + SESSION_DAYS * 86_400_000 });
    setCookie(c, SESSION_COOKIE, vault.sign(session), { ...cookieOpts, maxAge: SESSION_DAYS * 86_400 });
    return c.redirect('/');
  });

  // ---------------------------------------------------------------- auth wall
  app.use('*', async (c, next) => {
    const session = sessionOf(c);
    if (!session) return c.req.method === 'GET' ? c.redirect('/login') : c.text('Sign in first.', 401);
    c.set('csrf' as never, csrfFor(session) as never);
    if (c.req.method === 'POST') {
      const type = c.req.header('content-type') || '';
      const body = type.includes('form') ? await c.req.parseBody() : {};
      c.set('body' as never, body as never);
      if (!safeEqual(String(body._csrf || ''), csrfFor(session))) return c.text('This form expired. Go back and reload the page.', 403);
    }
    await next();
  });

  const csrf = (c: Context) => c.get('csrf' as never) as unknown as string;
  const form = (c: Context) => (c.get('body' as never) || {}) as unknown as Record<string, string | File | (string | File)[]>;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');

  app.post('/logout', c => { deleteCookie(c, SESSION_COOKIE, { path: '/' }); return c.redirect('/login'); });

  // ---------------------------------------------------------------- queue
  async function renderQueue(c: Context, extra: { error?: string; notice?: string; values?: Record<string, string> } = {}, status = 200) {
    const filter = ['upcoming', 'sent', 'problems', 'all'].includes(c.req.query('filter') || '') ? c.req.query('filter')! : 'upcoming';
    const posts = (await store.listPosts(200)).filter(p => {
      const s = p.deliveries.map(d => d.status);
      if (filter === 'upcoming') return s.some(x => x === 'scheduled' || x === 'publishing');
      if (filter === 'sent') return s.length > 0 && s.every(x => x === 'sent');
      if (filter === 'problems') return s.some(x => x === 'failed' || x === 'uncertain');
      return true;
    });
    if (filter === 'upcoming') posts.reverse();
    return c.html(queuePage({ posts, accounts: await store.listAccounts(), csrf: csrf(c), timezone: config.defaultTimezone, filter, ...extra }), status as 200);
  }

  app.get('/', c => renderQueue(c, { notice: c.req.query('notice') || undefined }));

  app.post('/posts', async c => {
    const body = form(c);
    const text = str(body.text).replace(/\r\n/g, '\n');
    const raw = body.accounts;
    const accountIds = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String);
    const when = str(body.when) === 'later' ? 'later' : 'now';
    const timezone = str(body.timezone) || config.defaultTimezone;
    const values = { text, accounts: accountIds.join(','), when, at: str(body.at), timezone };
    const fail = (error: string) => renderQueue(c, { error, values }, 400);

    const accounts = (await store.listAccounts()).filter(a => accountIds.includes(a.id));
    if (!accounts.length) return fail('Pick at least one account.');
    if (!isValidTimezone(timezone)) return fail('Pick a valid time zone.');

    let scheduledAt = Date.now();
    if (when === 'later') {
      try { scheduledAt = zonedToUtc(str(body.at), timezone); } catch { return fail('Pick a date and time.'); }
      if (scheduledAt < Date.now() - 60_000) return fail('That time is in the past. Pick a later time or choose Post now.');
    }

    let image: { bytes: Buffer; mime: string } | undefined;
    const file = body.image;
    if (file instanceof File && file.size > 0) {
      if (file.size > MAX_IMAGE_BYTES || !IMAGE_TYPES.has(file.type)) return fail('Images must be JPEG, PNG or WebP and at most 5 MB.');
      image = { bytes: Buffer.from(await file.arrayBuffer()), mime: file.type };
    }

    const problems = accounts.flatMap(a => getNetwork(a.network)!.validate({ text, hasImage: Boolean(image) }));
    if (problems.length) return fail([...new Set(problems)].join(' '));

    const mediaId = image ? await store.saveMedia(image.bytes, image.mime) : null;
    const id = await store.createPost({ text, mediaId, scheduledAt, timezone, accountIds: accounts.map(a => a.id) });
    if (when === 'now' && worker) await worker.tick().catch(() => undefined);
    return c.redirect(`/posts/${id}?notice=${encodeURIComponent(when === 'now' ? 'Post sent to the queue.' : 'Post scheduled.')}`);
  });

  async function renderPost(c: Context, id: string, extra: { error?: string; notice?: string } = {}, status = 200) {
    const post = await store.getPost(id);
    if (!post) return c.html(layout({ title: 'Not found', authed: true, csrf: csrf(c), body: '<div class="card">Post not found. <a href="/">Back</a></div>' }), 404);
    const editable = post.deliveries.length > 0 && post.deliveries.every(d => d.status === 'canceled' || (d.status === 'scheduled' && d.attempts === 0))
      && post.deliveries.some(d => d.status === 'scheduled');
    return c.html(postPage({ post, csrf: csrf(c), editable, ...extra }), status as 200);
  }

  app.get('/posts/:id', c => renderPost(c, c.req.param('id'), { notice: c.req.query('notice') || undefined }));

  app.post('/posts/:id/edit', async c => {
    const id = c.req.param('id');
    const body = form(c);
    const post = await store.getPost(id);
    if (!post) return c.redirect('/');
    const text = str(body.text).replace(/\r\n/g, '\n');
    const timezone = str(body.timezone);
    let scheduledAt: number;
    try { scheduledAt = zonedToUtc(str(body.at), timezone); } catch { return renderPost(c, id, { error: 'Pick a valid date, time and time zone.' }, 400); }
    if (scheduledAt < Date.now() - 60_000) return renderPost(c, id, { error: 'That time is in the past.' }, 400);
    const problems = post.deliveries.filter(d => d.status === 'scheduled').flatMap(d => getNetwork(d.network)!.validate({ text, hasImage: Boolean(post.media_id) }));
    if (problems.length) return renderPost(c, id, { error: [...new Set(problems)].join(' ') }, 400);
    const ok = await store.editPost(id, { text, scheduledAt, timezone });
    return ok ? c.redirect(`/posts/${id}?notice=Saved.`) : renderPost(c, id, { error: 'This post has started sending and can no longer be edited.' }, 409);
  });

  app.post('/posts/:id/cancel', async c => {
    const n = await store.cancelPost(c.req.param('id'));
    return c.redirect(`/posts/${c.req.param('id')}?notice=${encodeURIComponent(n ? 'Canceled.' : 'Nothing left to cancel.')}`);
  });

  app.post('/posts/:id/retry', async c => {
    const n = await store.retryPost(c.req.param('id'));
    if (n && worker) await worker.tick().catch(() => undefined);
    return c.redirect(`/posts/${c.req.param('id')}?notice=${encodeURIComponent(n ? 'Retrying now.' : 'Nothing to retry.')}`);
  });

  app.post('/posts/:id/delete', async c => {
    const ok = await store.deletePost(c.req.param('id'));
    return ok ? c.redirect('/?notice=Deleted.') : renderPost(c, c.req.param('id'), { error: 'This post is sending right now. Try again in a minute.' }, 409);
  });

  // ---------------------------------------------------------------- accounts
  const renderAccounts = async (c: Context, extra: { error?: string; notice?: string } = {}, status = 200) =>
    c.html(accountsPage({ accounts: await store.listAccounts(), csrf: csrf(c), ctx, ...extra }), status as 200);

  app.get('/accounts', c => renderAccounts(c, { notice: c.req.query('notice') || undefined, error: c.req.query('error') || undefined }));

  app.post('/accounts/:network/connect', async c => {
    const network = getNetwork(c.req.param('network'));
    if (!network || network.kind !== 'token' || !network.connect) return renderAccounts(c, { error: 'Unknown network.' }, 400);
    const body = form(c);
    const input: Record<string, string> = {};
    for (const f of network.fields || []) input[f.name] = str(body[f.name]);
    try {
      const result = await network.connect(input, ctx);
      await store.saveAccount(network.id, result);
      return c.redirect(`/accounts?notice=${encodeURIComponent(`${network.label} connected: ${result.displayName}`)}`);
    } catch (error) {
      return renderAccounts(c, { error: userMessage(error) }, 400);
    }
  });

  app.post('/accounts/:id/delete', async c => {
    await store.deleteAccount(c.req.param('id'));
    return c.redirect('/accounts?notice=Disconnected.');
  });

  app.get('/connect/:network/start', async c => {
    const network = getNetwork(c.req.param('network'));
    if (!network?.oauthStart || !network.isConfigured?.(ctx)) return c.redirect('/accounts?error=' + encodeURIComponent('This network is not configured.'));
    const state = randomToken();
    const start = network.oauthStart(state, ctx);
    setCookie(c, OAUTH_COOKIE, vault.sign(JSON.stringify({ state, verifier: start.verifier, network: network.id, exp: Date.now() + 10 * 60_000 })), { ...cookieOpts, maxAge: 600 });
    return c.redirect(start.url);
  });

  app.get('/connect/:network/callback', async c => {
    const network = getNetwork(c.req.param('network'));
    const raw = vault.verify(getCookie(c, OAUTH_COOKIE));
    deleteCookie(c, OAUTH_COOKIE, { path: '/' });
    let saved: { state?: string; verifier?: string; network?: string; exp?: number } = {};
    try { saved = raw ? JSON.parse(raw) : {}; } catch { /* invalid */ }
    const code = c.req.query('code');
    if (!network?.oauthCallback || !code || !saved.state || saved.network !== network.id || (saved.exp || 0) < Date.now() || !safeEqual(saved.state, c.req.query('state') || '')) {
      return c.redirect('/accounts?error=' + encodeURIComponent('Authorization failed or expired. Try connecting again.'));
    }
    try {
      const result = await network.oauthCallback({ code, verifier: saved.verifier }, ctx);
      await store.saveAccount(network.id, result);
      return c.redirect(`/accounts?notice=${encodeURIComponent(`${network.label} connected: ${result.displayName}`)}`);
    } catch (error) {
      return c.redirect('/accounts?error=' + encodeURIComponent(userMessage(error)));
    }
  });

  return app;
}
