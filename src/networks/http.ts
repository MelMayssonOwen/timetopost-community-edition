import { NetworkError } from './types.js';

export interface HttpResponse<T = any> { status: number; data: T; headers: Headers }

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  json?: unknown;
  form?: Record<string, string>;
  body?: BodyInit;
  timeoutMs?: number;
}

/**
 * Sends a request and never throws transport errors with URLs or headers inside
 * (they can carry tokens). A thrown NetworkError has status 0 when no response arrived.
 * `dispatched` tells callers whether the request may have reached the network.
 */
export async function request<T = any>(fetchImpl: typeof fetch, url: string, opts: RequestOptions = {}): Promise<HttpResponse<T> & { dispatched: true }> {
  const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': 'TimeToPost-Community/0.1', ...opts.headers };
  let body = opts.body;
  if (opts.json !== undefined) { body = JSON.stringify(opts.json); headers['Content-Type'] = 'application/json'; }
  if (opts.form) { body = new URLSearchParams(opts.form).toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; }
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: opts.method || (body === undefined ? 'GET' : 'POST'),
      headers, body, redirect: 'manual', signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
  } catch {
    throw new NetworkError('Network request failed or timed out.', 0);
  }
  const text = await response.text().catch(() => '');
  let data: any = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: response.status, data, headers: response.headers, dispatched: true };
}

/** Maps a failed publish HTTP status to a retry decision, following the upstream rules. */
export function classifyFailure(status: number, label: string, retryAfter?: string | null) {
  if (status === 429) {
    const seconds = Number(retryAfter);
    return { ok: false as const, error: `${label} rate limit reached.`, retryable: true, retryAfterSeconds: Number.isFinite(seconds) ? seconds : undefined };
  }
  if (status === 401 || status === 403) return { ok: false as const, error: `${label} rejected the credentials or permissions. Reconnect the account.` };
  if (status >= 400 && status < 500) return { ok: false as const, error: `${label} rejected the post (HTTP ${status}).` };
  // 5xx, redirects, timeouts after dispatch: the post may exist. Never retry blindly.
  return { ok: false as const, error: `${label} did not confirm the post (HTTP ${status || 'no response'}). Check the account before retrying.`, deliveryUnknown: true };
}
