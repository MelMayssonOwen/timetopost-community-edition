import { randomUUID } from 'node:crypto';
import { MAX_ATTEMPTS, RETRY_DELAYS_MS } from './config.js';
import type { Db } from './db.js';
import { getNetwork as defaultGetNetwork } from './networks/index.js';
import type { Ctx, Network, PublishResult } from './networks/types.js';
import type { Delivery, Store } from './store.js';

/** A claimed delivery is considered abandoned after this long (worker crashed or was killed). */
export const LOCK_MS = 5 * 60_000;

export interface WorkerOptions {
  store: Store;
  ctx: Ctx;
  maxLatenessMs: number;
  batchSize?: number;
  now?: () => number;
  getNetwork?: (id: string) => Network | undefined;
  log?: (message: string) => void;
}

export function retryDelay(attempt: number, retryAfterSeconds?: number): number {
  const base = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
  if (retryAfterSeconds && retryAfterSeconds > 0) return Math.min(Math.max(base, retryAfterSeconds * 1000), 3_600_000);
  return base;
}

/**
 * Claims due deliveries atomically: one UPDATE ... RETURNING moves them to
 * "publishing" with a fresh lock token, so two workers can never publish the same row.
 * Postgres also skips rows locked by a concurrent claim.
 */
export async function claimDue(db: Db, now: number, limit: number): Promise<Delivery[]> {
  const token = randomUUID();
  const pick = db.kind === 'postgres'
    ? `SELECT id FROM deliveries WHERE status = 'scheduled' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ? FOR UPDATE SKIP LOCKED`
    : `SELECT id FROM deliveries WHERE status = 'scheduled' AND next_attempt_at <= ? ORDER BY next_attempt_at LIMIT ?`;
  return db.all<Delivery>(
    `UPDATE deliveries SET status = 'publishing', lock_token = ?, locked_until = ?, attempts = attempts + 1, updated_at = ?
     WHERE status = 'scheduled' AND id IN (${pick}) RETURNING *`,
    [token, now + LOCK_MS, now, now, limit],
  );
}

export class Worker {
  private timer?: NodeJS.Timeout;
  private running = false;
  private stopped = false;
  private readonly now: () => number;
  private readonly getNetwork: (id: string) => Network | undefined;
  private readonly log: (message: string) => void;

  constructor(private readonly opts: WorkerOptions) {
    this.now = opts.now ?? Date.now;
    this.getNetwork = opts.getNetwork ?? defaultGetNetwork;
    this.log = opts.log ?? (m => console.log(`[worker] ${m}`));
  }

  start(intervalMs: number) {
    const loop = async () => {
      await this.tick().catch(e => this.log(`tick failed: ${e instanceof Error ? e.message : 'unknown error'}`));
      if (!this.stopped) this.timer = setTimeout(loop, intervalMs);
    };
    this.timer = setTimeout(loop, 1000);
  }

  /** Stops polling and waits (up to 25 s) for an in-flight pass to finish. */
  async stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    const deadline = Date.now() + 25_000;
    while (this.running && Date.now() < deadline) await new Promise(r => setTimeout(r, 200));
  }

  /** One scheduler pass. Returns how many deliveries were processed. */
  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      await this.recoverAbandoned();
      const claimed = await claimDue(this.opts.store.db, this.now(), this.opts.batchSize ?? 10);
      for (const delivery of claimed) await this.process(delivery);
      return claimed.length;
    } finally {
      this.running = false;
    }
  }

  /**
   * Rows stuck in "publishing" past their lock belong to a worker that died mid-send.
   * The post may already exist, so they are only retried for networks that are
   * idempotent; everything else is marked uncertain for the owner to check.
   */
  private async recoverAbandoned() {
    const db = this.opts.store.db;
    const now = this.now();
    const stale = await db.all<Delivery & { network: string }>(
      `SELECT d.*, a.network FROM deliveries d JOIN accounts a ON a.id = d.account_id WHERE d.status = 'publishing' AND d.locked_until < ?`, [now]);
    for (const d of stale) {
      if (this.getNetwork(d.network)?.idempotent && d.attempts < MAX_ATTEMPTS) {
        await db.run(`UPDATE deliveries SET status = 'scheduled', lock_token = NULL, locked_until = NULL, next_attempt_at = ?, updated_at = ? WHERE id = ? AND lock_token = ?`, [now, now, d.id, d.lock_token]);
      } else {
        await db.run(`UPDATE deliveries SET status = 'uncertain', lock_token = NULL, error = ?, updated_at = ? WHERE id = ? AND lock_token = ?`,
          ['The worker stopped while sending. Check the account, then retry if the post is missing.', now, d.id, d.lock_token]);
      }
    }
  }

  private async finish(d: Delivery, fields: Partial<Delivery>) {
    const keys = Object.keys(fields) as (keyof Delivery)[];
    const sets = keys.map(k => `${k} = ?`).join(', ');
    // The lock token guards against a slow worker overwriting a row it no longer owns.
    await this.opts.store.db.run(
      `UPDATE deliveries SET ${sets}, lock_token = NULL, locked_until = NULL, updated_at = ? WHERE id = ? AND lock_token = ?`,
      [...keys.map(k => fields[k]), this.now(), d.id, d.lock_token],
    );
  }

  private async process(d: Delivery) {
    const { store, ctx } = this.opts;
    const post = await store.db.get<{ text: string; media_id: string | null; scheduled_at: number }>(`SELECT text, media_id, scheduled_at FROM posts WHERE id = ?`, [d.post_id]);
    const account = await store.getAccount(d.account_id);
    const network = account && this.getNetwork(account.network);
    if (!post || !account || !network) return this.finish(d, { status: 'failed', error: 'The post or account no longer exists.' });

    // Measured from when this attempt was due, so a manual retry of a late post goes out.
    if (this.now() - d.next_attempt_at > this.opts.maxLatenessMs) {
      return this.finish(d, { status: 'failed', error: 'The server was offline at the scheduled time and the post is too late to send. Retry to send it now.' });
    }

    let result: PublishResult;
    try {
      let creds = await store.getCredentials(account.id);
      if (network.refresh) {
        const fresh = await network.refresh(creds, ctx);
        if (fresh) { creds = fresh; await store.updateCredentials(account.id, fresh); }
      }
      const media = post.media_id ? await store.getMedia(post.media_id) : undefined;
      const errors = network.validate({ text: post.text, hasImage: Boolean(media) });
      if (errors.length) return this.finish(d, { status: 'failed', error: errors.join(' ') });
      result = await network.publish(creds, {
        text: post.text,
        image: media && post.media_id ? { ...media, url: `${ctx.baseUrl}/media/${post.media_id}` } : undefined,
        idempotencyKey: d.id,
        options: account.options,
        scheduledAt: post.scheduled_at,
      }, ctx);
    } catch (error) {
      // Thrown before or during the call. Adapters return results for sends, so this is a setup error.
      result = { ok: false, error: error instanceof Error ? error.message : 'Publishing failed.', retryable: false };
    }

    if (result.ok) {
      this.log(`sent delivery ${d.id} to ${network.id}`);
      return this.finish(d, { status: 'sent', remote_id: result.remoteId, remote_url: result.url ?? null, error: null, sent_at: this.now() });
    }
    if (result.deliveryUnknown) {
      return this.finish(d, { status: 'uncertain', error: result.error });
    }
    if (result.retryable && d.attempts < MAX_ATTEMPTS) {
      const wait = retryDelay(d.attempts, result.retryAfterSeconds);
      this.log(`delivery ${d.id} to ${network.id} will retry in ${Math.round(wait / 1000)}s`);
      return this.finish(d, { status: 'scheduled', next_attempt_at: this.now() + wait, error: `${result.error} Retrying (attempt ${d.attempts + 1} of ${MAX_ATTEMPTS}).` });
    }
    this.log(`delivery ${d.id} to ${network.id} failed`);
    return this.finish(d, { status: 'failed', error: result.error });
  }
}
