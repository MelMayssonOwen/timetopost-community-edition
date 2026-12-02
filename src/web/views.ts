import { MAX_ACCOUNTS, MAX_ATTEMPTS } from '../config.js';
import { NETWORKS, getNetwork } from '../networks/index.js';
import type { Ctx, Network } from '../networks/types.js';
import type { Account, PostWithDeliveries } from '../store.js';
import { formatInZone, listTimezones, utcToZonedInput } from '../time.js';

export const CLOUD_URL = 'https://timetopost.co/?utm_source=github&utm_medium=selfhost&utm_campaign=community_edition';

export function esc(value: unknown): string {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--ink:#16181d;--muted:#5c6370;--line:#e3e6eb;--accent:#2f5bea;--ok:#167a3e;--warn:#9a6700;--bad:#b42318}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink)}
a{color:var(--accent)}header{background:var(--card);border-bottom:1px solid var(--line)}
.wrap{max-width:960px;margin:0 auto;padding:0 20px}header .wrap{display:flex;align-items:center;gap:20px;height:56px}
.brand{font-weight:700;text-decoration:none;color:var(--ink)}.brand small{font-weight:500;color:var(--muted);margin-left:6px}
nav{display:flex;gap:16px;flex:1}nav a{text-decoration:none;color:var(--muted)}nav a.on{color:var(--ink);font-weight:600}
main{padding:24px 0 48px}.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:20px;margin-bottom:20px}
h1{font-size:22px;margin:0 0 16px}h2{font-size:17px;margin:0 0 12px}label{display:block;font-weight:600;margin:12px 0 4px}
input[type=text],input[type=password],input[type=url],input[type=datetime-local],select,textarea{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:7px;font:inherit;background:#fff}
textarea{min-height:130px;resize:vertical}.row{display:flex;gap:12px;flex-wrap:wrap}.row>*{flex:1;min-width:200px}
button,.btn{display:inline-block;background:var(--accent);color:#fff;border:0;border-radius:7px;padding:9px 16px;font:inherit;font-weight:600;cursor:pointer;text-decoration:none}
button.ghost,.btn.ghost{background:transparent;color:var(--ink);border:1px solid var(--line)}button.danger{background:var(--bad)}
.muted{color:var(--muted)}.small{font-size:13px}.err{background:#fdecea;color:var(--bad);border-radius:7px;padding:10px 12px;margin-bottom:16px}
.note{background:#eef3ff;border-radius:7px;padding:10px 12px;margin-bottom:16px}
.accounts{display:flex;flex-wrap:wrap;gap:8px}.chip{border:1px solid var(--line);border-radius:999px;padding:5px 12px;display:flex;gap:6px;align-items:center;font-weight:500}
.post{border-top:1px solid var(--line);padding:14px 0}.post:first-child{border-top:0}.post p{margin:4px 0 8px;white-space:pre-wrap;word-break:break-word}
.badge{display:inline-block;border-radius:6px;padding:1px 8px;font-size:12px;font-weight:600;background:#eef0f3;color:var(--muted)}
.b-sent{background:#e6f4ea;color:var(--ok)}.b-failed,.b-uncertain{background:#fdecea;color:var(--bad)}.b-publishing{background:#fff4d6;color:var(--warn)}.b-scheduled{background:#eef3ff;color:var(--accent)}
.deliv{font-size:13px;margin:3px 0}.tabs{display:flex;gap:8px;margin-bottom:12px}.tabs a{text-decoration:none;padding:4px 12px;border-radius:999px;color:var(--muted)}.tabs a.on{background:var(--ink);color:#fff}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:14px}.grid .card{margin:0}
details summary{cursor:pointer;font-weight:600}footer{color:var(--muted);font-size:13px;padding:24px 0;border-top:1px solid var(--line)}
footer .wrap{display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px}code{background:#eef0f3;border-radius:4px;padding:1px 5px;font-size:13px}
.inline{display:inline}.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:12px}
`;

export function layout(opts: { title: string; body: string; active?: string; authed?: boolean; csrf?: string }): string {
  const link = (href: string, label: string, key: string) => `<a href="${href}" class="${opts.active === key ? 'on' : ''}">${label}</a>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(opts.title)} · TimeToPost Community</title><style>${CSS}</style></head><body>
<header><div class="wrap"><a class="brand" href="/">TimeToPost<small>Community</small></a>
${opts.authed ? `<nav>${link('/', 'Queue', 'queue')}${link('/accounts', 'Accounts', 'accounts')}</nav>
<form method="post" action="/logout" class="inline"><input type="hidden" name="_csrf" value="${esc(opts.csrf)}"><button class="ghost small" type="submit">Log out</button></form>` : ''}
</div></header><main><div class="wrap">${opts.body}</div></main>
<footer><div class="wrap"><span>TimeToPost Community Edition, licensed AGPL-3.0</span>
<a href="${CLOUD_URL}&utm_content=ui_footer" target="_blank" rel="noopener">TimeToPost Cloud</a></div></footer></body></html>`;
}

export function loginPage(error?: string): string {
  return layout({ title: 'Sign in', body: `<div class="card" style="max-width:380px;margin:40px auto">
<h1>Sign in</h1>${error ? `<div class="err">${esc(error)}</div>` : ''}
<form method="post" action="/login"><label for="u">Username</label><input type="text" id="u" name="username" autocomplete="username" required>
<label for="p">Password</label><input type="password" id="p" name="password" autocomplete="current-password" required>
<div class="actions"><button type="submit">Sign in</button></div></form></div>` });
}

function statusBadge(status: string): string {
  const label: Record<string, string> = { scheduled: 'Scheduled', publishing: 'Sending', sent: 'Sent', failed: 'Failed', uncertain: 'Check needed', canceled: 'Canceled' };
  return `<span class="badge b-${esc(status)}">${esc(label[status] || status)}</span>`;
}

function timezoneSelect(name: string, selected: string): string {
  return `<select name="${name}" id="${name}" data-tz-default="${esc(selected)}">${listTimezones().map(tz => `<option${tz === selected ? ' selected' : ''}>${esc(tz)}</option>`).join('')}</select>`;
}

const COMPOSE_JS = `
(function(){
  var f=document.getElementById('compose');if(!f)return;
  var tz=f.querySelector('[name=timezone]');
  if(tz&&tz.dataset.fresh==='1'){try{var b=Intl.DateTimeFormat().resolvedOptions().timeZone;for(var i=0;i<tz.options.length;i++){if(tz.options[i].value===b){tz.value=b;break}}}catch(e){}}
  var text=f.querySelector('textarea'),out=document.getElementById('count');
  function limit(){var m=Infinity;f.querySelectorAll('input[name=accounts]:checked').forEach(function(c){m=Math.min(m,+c.dataset.limit)});return m}
  function upd(){if(!out)return;var n=Array.from(text.value).length,m=limit();out.textContent=m===Infinity?n+' characters':n+' / '+m;out.style.color=n>m?'#b42318':''}
  f.addEventListener('input',upd);upd();
  var when=f.querySelectorAll('input[name=when]'),box=document.getElementById('later');
  function sw(){var v=f.querySelector('input[name=when]:checked');box.style.display=v&&v.value==='later'?'':'none'}
  when.forEach(function(r){r.addEventListener('change',sw)});sw();
})();`;

export function composeForm(opts: { accounts: Account[]; csrf: string; timezone: string; error?: string; values?: Record<string, string> }): string {
  const v = opts.values || {};
  if (!opts.accounts.length) {
    return `<div class="card"><h2>New post</h2><p>Connect an account first.</p><a class="btn" href="/accounts">Connect an account</a></div>`;
  }
  const checked = new Set((v.accounts || '').split(',').filter(Boolean));
  const accounts = opts.accounts.map(a => {
    const n = getNetwork(a.network);
    return `<label class="chip"><input type="checkbox" name="accounts" value="${esc(a.id)}" data-limit="${n?.textLimit ?? 99999}"${checked.has(a.id) ? ' checked' : ''}> ${esc(n?.label || a.network)}: ${esc(a.display_name)}</label>`;
  }).join('');
  return `<div class="card"><h2>New post</h2>${opts.error ? `<div class="err">${esc(opts.error)}</div>` : ''}
<form id="compose" method="post" action="/posts" enctype="multipart/form-data"><input type="hidden" name="_csrf" value="${esc(opts.csrf)}">
<label>Accounts</label><div class="accounts">${accounts}</div>
<label for="text">Text</label><textarea id="text" name="text" placeholder="What do you want to post?">${esc(v.text)}</textarea>
<div class="small muted" id="count"></div>
<label for="image">Image (optional, JPEG, PNG or WebP up to 5 MB)</label><input type="file" id="image" name="image" accept="image/jpeg,image/png,image/webp">
<label>When</label>
<label class="chip" style="display:inline-flex;margin-right:8px"><input type="radio" name="when" value="now"${v.when === 'later' ? '' : ' checked'}> Post now</label>
<label class="chip" style="display:inline-flex"><input type="radio" name="when" value="later"${v.when === 'later' ? ' checked' : ''}> Schedule</label>
<div id="later" class="row"><div><label for="at">Date and time</label><input type="datetime-local" id="at" name="at" value="${esc(v.at)}"></div>
<div><label for="timezone">Time zone</label>${timezoneSelect('timezone', v.timezone || opts.timezone).replace('<select', `<select data-fresh="${v.timezone ? '0' : '1'}"`)}</div></div>
<div class="actions"><button type="submit">Save post</button></div></form></div><script>${COMPOSE_JS}</script>`;
}

export function postSummary(p: PostWithDeliveries, linkSelf = true): string {
  const deliveries = p.deliveries.map(d => {
    const n = getNetwork(d.network);
    const link = d.remote_url ? ` <a href="${esc(d.remote_url)}" target="_blank" rel="noopener">View post</a>` : d.remote_id ? ` <span class="muted">id ${esc(d.remote_id)}</span>` : '';
    const retry = d.status === 'scheduled' && d.attempts > 0 ? ` <span class="muted">retry ${d.attempts + 1} of ${MAX_ATTEMPTS}</span>` : '';
    const sentAt = d.status === 'sent' && d.sent_at ? ` <span class="muted">at ${esc(formatInZone(d.sent_at, p.timezone).replace(/ \(.*\)$/, ''))}</span>` : '';
    return `<div class="deliv">${statusBadge(d.status)} ${esc(n?.label || d.network)}: ${esc(d.display_name)}${sentAt}${link}${retry}${d.error && d.status !== 'sent' ? `<div class="small" style="color:var(--bad)">${esc(d.error)}</div>` : ''}</div>`;
  }).join('');
  return `<div class="post"><div class="small muted">${esc(formatInZone(p.scheduled_at, p.timezone))}${linkSelf ? ` · <a href="/posts/${esc(p.id)}">Open</a>` : ''}</div>
<p>${esc(p.text.length > 400 ? p.text.slice(0, 400) + '...' : p.text)}${p.media_id ? ' <span class="badge">image</span>' : ''}</p>${deliveries}</div>`;
}

export function queuePage(opts: { posts: PostWithDeliveries[]; accounts: Account[]; csrf: string; timezone: string; filter: string; error?: string; notice?: string; values?: Record<string, string> }): string {
  const tabs = [['upcoming', 'Upcoming'], ['sent', 'Sent'], ['problems', 'Failed'], ['all', 'All']]
    .map(([k, l]) => `<a href="/?filter=${k}" class="${opts.filter === k ? 'on' : ''}">${l}</a>`).join('');
  const list = opts.posts.length ? opts.posts.map(p => postSummary(p)).join('') : '<p class="muted">Nothing here yet.</p>';
  return layout({
    title: 'Queue', active: 'queue', authed: true, csrf: opts.csrf,
    body: `${opts.notice ? `<div class="note">${esc(opts.notice)}</div>` : ''}${composeForm(opts)}
<div class="card"><h2>Posts</h2><div class="tabs">${tabs}</div>${list}</div>`,
  });
}

export function postPage(opts: { post: PostWithDeliveries; csrf: string; editable: boolean; error?: string; notice?: string }): string {
  const p = opts.post;
  const hidden = `<input type="hidden" name="_csrf" value="${esc(opts.csrf)}">`;
  const canCancel = p.deliveries.some(d => d.status === 'scheduled');
  const canRetry = p.deliveries.some(d => d.status === 'failed' || d.status === 'uncertain');
  const edit = opts.editable ? `<div class="card"><h2>Edit</h2><form method="post" action="/posts/${esc(p.id)}/edit">${hidden}
<label for="text">Text</label><textarea id="text" name="text">${esc(p.text)}</textarea>
<div class="row"><div><label for="at">Date and time</label><input type="datetime-local" id="at" name="at" value="${esc(utcToZonedInput(p.scheduled_at, p.timezone))}"></div>
<div><label for="timezone">Time zone</label>${timezoneSelect('timezone', p.timezone)}</div></div>
<div class="actions"><button type="submit">Save changes</button></div></form></div>` : '';
  const uncertain = p.deliveries.some(d => d.status === 'uncertain')
    ? '<div class="note">"Check needed" means the network may have received the post. Look at the account first; retry only if the post is missing.</div>' : '';
  return layout({
    title: 'Post', active: 'queue', authed: true, csrf: opts.csrf,
    body: `<p><a href="/">Back to queue</a></p>${opts.error ? `<div class="err">${esc(opts.error)}</div>` : ''}${opts.notice ? `<div class="note">${esc(opts.notice)}</div>` : ''}${uncertain}
<div class="card"><h1>Post</h1>${postSummary(p, false)}<div class="actions">
${canCancel ? `<form method="post" action="/posts/${esc(p.id)}/cancel" class="inline">${hidden}<button class="ghost" type="submit">Cancel scheduled</button></form>` : ''}
${canRetry ? `<form method="post" action="/posts/${esc(p.id)}/retry" class="inline">${hidden}<button type="submit">Retry failed now</button></form>` : ''}
<form method="post" action="/posts/${esc(p.id)}/delete" class="inline" onsubmit="return confirm('Delete this post from the queue? Posts already sent stay on the networks.')">${hidden}<button class="danger" type="submit">Delete</button></form>
</div></div>${edit}`,
  });
}

function networkCard(n: Network, ctx: Ctx, csrf: string, full: boolean): string {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(csrf)}">`;
  let action: string;
  if (n.kind === 'oauth') {
    const configured = n.isConfigured?.(ctx);
    action = configured && !full
      ? `<a class="btn" href="/connect/${n.id}/start">Connect ${esc(n.label)}</a>`
      : configured ? '' : `<p class="small muted">Set ${n.envVars!.map(e => `<code>${e}</code>`).join(' and ')} in .env, then restart.</p>`;
    action += `<p class="small muted">Callback URL: <code>${esc(ctx.baseUrl)}/connect/${n.id}/callback</code></p>`;
  } else if (full) {
    action = '';
  } else {
    const fields = (n.fields || []).map(f => {
      const id = `${n.id}-${f.name}`;
      const input = f.type === 'select'
        ? `<select id="${id}" name="${f.name}">${(f.options || []).map(o => `<option value="${esc(o.value)}">${esc(o.label)}</option>`).join('')}</select>`
        : `<input type="${f.type || 'text'}" id="${id}" name="${f.name}" placeholder="${esc(f.placeholder)}"${f.optional ? '' : ' required'} autocomplete="off">`;
      return `<label for="${id}">${esc(f.label)}${f.optional ? ' <span class="muted small">(optional)</span>' : ''}</label>${input}${f.help ? `<div class="small muted">${esc(f.help)}</div>` : ''}`;
    }).join('');
    action = `<details><summary>Connect</summary><form method="post" action="/accounts/${n.id}/connect">${hidden}${fields}<div class="actions"><button type="submit">Connect ${esc(n.label)}</button></div></form></details>`;
  }
  return `<div class="card"><h2>${esc(n.label)}</h2><p class="small muted">${esc(n.connectHelp)}</p>${action}</div>`;
}

export function accountsPage(opts: { accounts: Account[]; csrf: string; ctx: Ctx; error?: string; notice?: string }): string {
  const hidden = `<input type="hidden" name="_csrf" value="${esc(opts.csrf)}">`;
  const full = opts.accounts.length >= MAX_ACCOUNTS;
  const list = opts.accounts.length ? opts.accounts.map(a => `<div class="post" style="display:flex;justify-content:space-between;align-items:center;gap:12px">
<div><strong>${esc(getNetwork(a.network)?.label || a.network)}</strong> ${esc(a.display_name)}</div>
<form method="post" action="/accounts/${esc(a.id)}/delete" onsubmit="return confirm('Disconnect this account? Its scheduled posts are removed.')">${hidden}<button class="ghost small" type="submit">Disconnect</button></form></div>`).join('')
    : '<p class="muted">No accounts yet.</p>';
  return layout({
    title: 'Accounts', active: 'accounts', authed: true, csrf: opts.csrf,
    body: `${opts.error ? `<div class="err">${esc(opts.error)}</div>` : ''}${opts.notice ? `<div class="note">${esc(opts.notice)}</div>` : ''}
<div class="card"><h1>Connected accounts <span class="muted small">${opts.accounts.length} of ${MAX_ACCOUNTS}</span></h1>${list}
${full ? `<p class="small muted">The Community Edition connects up to ${MAX_ACCOUNTS} accounts. <a href="${CLOUD_URL}&utm_content=ui_account_limit" target="_blank" rel="noopener">TimeToPost Cloud</a> has no account limit.</p>` : ''}</div>
<h2>Add an account</h2><div class="grid">${NETWORKS.map(n => networkCard(n, opts.ctx, opts.csrf, full)).join('')}</div>`,
  });
}
