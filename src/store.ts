import { randomUUID } from 'node:crypto';
import { MAX_ACCOUNTS } from './config.js';
import type { Vault } from './crypto.js';
import type { Db } from './db.js';
import type { ConnectResult, Credentials } from './networks/types.js';

export type DeliveryStatus = 'scheduled' | 'publishing' | 'sent' | 'failed' | 'uncertain' | 'canceled';

export interface Account { id: string; network: string; external_id: string; display_name: string; options: Record<string, unknown>; created_at: number }
export interface Post { id: string; text: string; media_id: string | null; scheduled_at: number; timezone: string; created_at: number; updated_at: number }
export interface Delivery {
  id: string; post_id: string; account_id: string; status: DeliveryStatus; attempts: number; next_attempt_at: number;
  lock_token: string | null; locked_until: number | null; remote_id: string | null; remote_url: string | null;
  error: string | null; sent_at: number | null; updated_at: number;
}
export interface PostWithDeliveries extends Post { deliveries: (Delivery & { network: string; display_name: string })[] }

export class AccountLimitError extends Error {}

export class Store {
  constructor(readonly db: Db, private readonly vault: Vault) {}

  // ---------------------------------------------------------------- accounts
  async listAccounts(): Promise<Account[]> {
    const rows = await this.db.all(`SELECT id, network, external_id, display_name, options, created_at FROM accounts ORDER BY created_at`);
    return rows.map(r => ({ ...r, options: JSON.parse(r.options || '{}') })) as Account[];
  }

  async getAccount(id: string): Promise<Account | undefined> {
    const r = await this.db.get(`SELECT id, network, external_id, display_name, options, created_at FROM accounts WHERE id = ?`, [id]);
    return r ? ({ ...r, options: JSON.parse(r.options || '{}') } as Account) : undefined;
  }

  async getCredentials(accountId: string): Promise<Credentials> {
    const r = await this.db.get<{ credentials: string }>(`SELECT credentials FROM accounts WHERE id = ?`, [accountId]);
    if (!r) throw new Error('Account not found.');
    return this.vault.decrypt(r.credentials);
  }

  async updateCredentials(accountId: string, creds: Credentials): Promise<void> {
    await this.db.run(`UPDATE accounts SET credentials = ? WHERE id = ?`, [this.vault.encrypt(creds), accountId]);
  }

  /** Inserts or reconnects an account. Enforces the Community Edition account cap. */
  async saveAccount(network: string, result: ConnectResult): Promise<string> {
    const existing = await this.db.get<{ id: string }>(`SELECT id FROM accounts WHERE network = ? AND external_id = ?`, [network, result.externalId]);
    const encrypted = this.vault.encrypt(result.credentials);
    const options = JSON.stringify(result.options || {});
    if (existing) {
      await this.db.run(`UPDATE accounts SET credentials = ?, display_name = ?, options = ? WHERE id = ?`, [encrypted, result.displayName, options, existing.id]);
      return existing.id;
    }
    const count = await this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM accounts`);
    if (Number(count?.n || 0) >= MAX_ACCOUNTS) throw new AccountLimitError(`The Community Edition connects up to ${MAX_ACCOUNTS} accounts.`);
    const id = randomUUID();
    await this.db.run(
      `INSERT INTO accounts (id, network, external_id, display_name, credentials, options, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, network, result.externalId, result.displayName, encrypted, options, Date.now()],
    );
    return id;
  }

  async deleteAccount(id: string): Promise<void> {
    await this.db.run(`DELETE FROM accounts WHERE id = ?`, [id]);
  }

  // ---------------------------------------------------------------- media
  async saveMedia(bytes: Buffer, mime: string): Promise<string> {
    const id = randomUUID();
    await this.db.run(`INSERT INTO media (id, mime, size, data, created_at) VALUES (?, ?, ?, ?, ?)`, [id, mime, bytes.length, bytes.toString('base64'), Date.now()]);
    return id;
  }

  async getMedia(id: string): Promise<{ bytes: Buffer; mime: string } | undefined> {
    const r = await this.db.get<{ mime: string; data: string }>(`SELECT mime, data FROM media WHERE id = ?`, [id]);
    return r ? { bytes: Buffer.from(r.data, 'base64'), mime: r.mime } : undefined;
  }

  // ---------------------------------------------------------------- posts
  async createPost(input: { text: string; mediaId?: string | null; scheduledAt: number; timezone: string; accountIds: string[] }): Promise<string> {
    const id = randomUUID();
    const now = Date.now();
    await this.db.run(
      `INSERT INTO posts (id, text, media_id, scheduled_at, timezone, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, input.text, input.mediaId || null, input.scheduledAt, input.timezone, now, now],
    );
    for (const accountId of input.accountIds) {
      await this.db.run(
        `INSERT INTO deliveries (id, post_id, account_id, status, attempts, next_attempt_at, updated_at) VALUES (?, ?, ?, 'scheduled', 0, ?, ?)`,
        [randomUUID(), id, accountId, input.scheduledAt, now],
      );
    }
    return id;
  }

  async getPost(id: string): Promise<PostWithDeliveries | undefined> {
    const post = await this.db.get<Post>(`SELECT * FROM posts WHERE id = ?`, [id]);
    if (!post) return undefined;
    return { ...post, deliveries: await this.deliveriesFor([id]) };
  }

  async listPosts(limit = 100): Promise<PostWithDeliveries[]> {
    const posts = await this.db.all<Post>(`SELECT * FROM posts ORDER BY scheduled_at DESC LIMIT ?`, [limit]);
    const deliveries = posts.length ? await this.deliveriesFor(posts.map(p => p.id)) : [];
    return posts.map(p => ({ ...p, deliveries: deliveries.filter(d => d.post_id === p.id) }));
  }

  private async deliveriesFor(postIds: string[]) {
    return this.db.all<Delivery & { network: string; display_name: string }>(
      `SELECT d.*, a.network, a.display_name FROM deliveries d JOIN accounts a ON a.id = d.account_id
       WHERE d.post_id IN (${postIds.map(() => '?').join(',')}) ORDER BY a.created_at`, postIds,
    );
  }

  /** Edits text and time. Only deliveries that have not started are changed. Returns false if nothing is editable. */
  async editPost(id: string, input: { text: string; scheduledAt: number; timezone: string }): Promise<boolean> {
    const started = await this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM deliveries WHERE post_id = ? AND (status <> 'scheduled' OR attempts > 0) AND status <> 'canceled'`, [id]);
    if (Number(started?.n || 0) > 0) return false;
    const now = Date.now();
    await this.db.run(`UPDATE posts SET text = ?, scheduled_at = ?, timezone = ?, updated_at = ? WHERE id = ?`, [input.text, input.scheduledAt, input.timezone, now, id]);
    await this.db.run(`UPDATE deliveries SET next_attempt_at = ?, updated_at = ? WHERE post_id = ? AND status = 'scheduled'`, [input.scheduledAt, now, id]);
    return true;
  }

  /** Cancels deliveries that have not been claimed by the worker. */
  async cancelPost(id: string): Promise<number> {
    return this.db.run(`UPDATE deliveries SET status = 'canceled', updated_at = ? WHERE post_id = ? AND status = 'scheduled'`, [Date.now(), id]);
  }

  /** Puts failed or uncertain deliveries back in the queue for now. */
  async retryPost(id: string): Promise<number> {
    const now = Date.now();
    return this.db.run(
      `UPDATE deliveries SET status = 'scheduled', attempts = 0, next_attempt_at = ?, error = NULL, updated_at = ? WHERE post_id = ? AND status IN ('failed', 'uncertain')`,
      [now, now, id],
    );
  }

  async deletePost(id: string): Promise<boolean> {
    const busy = await this.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM deliveries WHERE post_id = ? AND status = 'publishing'`, [id]);
    if (Number(busy?.n || 0) > 0) return false;
    await this.db.run(`DELETE FROM deliveries WHERE post_id = ?`, [id]);
    await this.db.run(`DELETE FROM posts WHERE id = ?`, [id]);
    return true;
  }
}
