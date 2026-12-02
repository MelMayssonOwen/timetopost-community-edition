import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type Row = Record<string, any>;

/** Minimal async SQL interface shared by SQLite and Postgres. Queries use `?` placeholders. */
export interface Db {
  kind: 'sqlite' | 'postgres';
  all<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = Row>(sql: string, params?: unknown[]): Promise<T | undefined>;
  run(sql: string, params?: unknown[]): Promise<number>;
  close(): Promise<void>;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL,
    external_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    credentials TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '{}',
    created_at BIGINT NOT NULL,
    UNIQUE (network, external_id)
  )`,
  `CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    media_id TEXT REFERENCES media(id) ON DELETE SET NULL,
    scheduled_at BIGINT NOT NULL,
    timezone TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY,
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at BIGINT NOT NULL,
    lock_token TEXT,
    locked_until BIGINT,
    remote_id TEXT,
    remote_url TEXT,
    error TEXT,
    sent_at BIGINT,
    updated_at BIGINT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS deliveries_due ON deliveries (status, next_attempt_at)`,
  `CREATE INDEX IF NOT EXISTS deliveries_post ON deliveries (post_id)`,
];

async function migrate(db: Db) {
  for (const statement of SCHEMA) await db.run(statement);
  await db.run(`INSERT INTO meta (key, value) VALUES ('schema_version', '1') ON CONFLICT (key) DO NOTHING`);
}

async function openSqlite(file: string): Promise<Db> {
  const { default: Database } = await import('better-sqlite3');
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const sqlite = new Database(file);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('foreign_keys = ON');
  const norm = (params: unknown[]) => params.map(p => typeof p === 'boolean' ? (p ? 1 : 0) : p);
  return {
    kind: 'sqlite',
    async all(sql, params = []) { return sqlite.prepare(sql).all(...norm(params)) as any[]; },
    async get(sql, params = []) {
      const statement = sqlite.prepare(sql);
      return (statement.reader ? statement.get(...norm(params)) : (statement.run(...norm(params)), undefined)) as any;
    },
    async run(sql, params = []) {
      const statement = sqlite.prepare(sql);
      if (statement.reader) return statement.all(...norm(params)).length;
      return statement.run(...norm(params)).changes;
    },
    async close() { sqlite.close(); },
  };
}

/** Converts `?` placeholders to `$n`. Our SQL never puts `?` inside string literals. */
export function toPgParams(sql: string): string {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
}

async function openPostgres(url: string): Promise<Db> {
  const pg = await import('pg');
  const { Pool, types } = pg.default;
  types.setTypeParser(20, (v: string) => Number(v)); // BIGINT -> number (ms timestamps fit)
  const pool = new Pool({ connectionString: url, max: 5 });
  return {
    kind: 'postgres',
    async all(sql, params = []) { return (await pool.query(toPgParams(sql), params)).rows; },
    async get(sql, params = []) { return (await pool.query(toPgParams(sql), params)).rows[0]; },
    async run(sql, params = []) { const r = await pool.query(toPgParams(sql), params); return r.rowCount ?? 0; },
    async close() { await pool.end(); },
  };
}

export async function openDb(databaseUrl: string): Promise<Db> {
  let db: Db;
  if (/^postgres(ql)?:\/\//.test(databaseUrl)) db = await openPostgres(databaseUrl);
  else if (databaseUrl.startsWith('sqlite:')) db = await openSqlite(databaseUrl.slice('sqlite:'.length) || ':memory:');
  else throw new Error('DATABASE_URL must start with sqlite: or postgres://');
  await migrate(db);
  return db;
}
