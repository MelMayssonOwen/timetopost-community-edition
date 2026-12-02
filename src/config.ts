/** All runtime settings come from the environment. See .env.example. */

/** The Community Edition connects at most this many accounts. TimeToPost Cloud has no cap. */
export const MAX_ACCOUNTS = 5;

/** Publishing attempts per account before a post is marked failed. */
export const MAX_ATTEMPTS = 4;

/** Wait before retry n (1-based). The last value repeats. */
export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000];

export interface Config {
  port: number;
  baseUrl: string;
  databaseUrl: string;
  encryptionKey: Buffer;
  adminUser: string;
  adminPassword: string;
  worker: boolean;
  pollIntervalMs: number;
  maxLatenessMs: number;
  defaultTimezone: string;
  secureCookies: boolean;
  env: NodeJS.ProcessEnv;
}

function decodeKey(raw: string | undefined): Buffer {
  const value = raw?.trim();
  if (!value) {
    throw new Error('ENCRYPTION_KEY is missing. Run ./install.sh or set a 32-byte key (openssl rand -base64 32).');
  }
  const key = /^[0-9a-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64');
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must decode to 32 bytes (openssl rand -base64 32).');
  return key;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = Number(env.PORT || 3000);
  const baseUrl = (env.BASE_URL || `http://localhost:${port}`).replace(/\/+$/, '');
  const adminPassword = env.ADMIN_PASSWORD || '';
  if (adminPassword.length < 12) throw new Error('ADMIN_PASSWORD must be at least 12 characters. Run ./install.sh to generate one.');
  const defaultTimezone = env.DEFAULT_TIMEZONE || 'UTC';
  try { new Intl.DateTimeFormat('en-US', { timeZone: defaultTimezone }); }
  catch { throw new Error(`DEFAULT_TIMEZONE "${defaultTimezone}" is not a valid IANA time zone.`); }
  return {
    port,
    baseUrl,
    databaseUrl: env.DATABASE_URL || 'sqlite:./data/timetopost.db',
    encryptionKey: decodeKey(env.ENCRYPTION_KEY),
    adminUser: env.ADMIN_USER || 'admin',
    adminPassword,
    worker: env.WORKER !== 'off',
    pollIntervalMs: Math.max(1000, Number(env.POLL_INTERVAL_SECONDS || 10) * 1000),
    maxLatenessMs: Math.max(60_000, Number(env.MAX_LATENESS_HOURS || 24) * 3_600_000),
    defaultTimezone,
    secureCookies: env.SECURE_COOKIES ? env.SECURE_COOKIES === 'true' : baseUrl.startsWith('https://'),
    env,
  };
}
