import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * First-run convenience: when ENCRYPTION_KEY or ADMIN_PASSWORD are not set, generate
 * them once and keep them in DATA_DIR/secrets.json (mode 600). The admin password is
 * written to DATA_DIR/initial-admin-password, never to the logs.
 * Setting both in .env (./install.sh does this) keeps the key off the data volume.
 */
export function ensureSecrets(env: NodeJS.ProcessEnv): void {
  if (env.ENCRYPTION_KEY?.trim() && env.ADMIN_PASSWORD?.trim()) return;
  const dir = env.DATA_DIR || './data';
  const file = join(dir, 'secrets.json');
  mkdirSync(dir, { recursive: true });
  let saved: { encryptionKey?: string; adminPassword?: string } = {};
  if (existsSync(file)) saved = JSON.parse(readFileSync(file, 'utf8'));
  let changed = false;
  if (!saved.encryptionKey) { saved.encryptionKey = randomBytes(32).toString('base64'); changed = true; }
  if (!saved.adminPassword) {
    saved.adminPassword = randomBytes(15).toString('base64url');
    const pwFile = join(dir, 'initial-admin-password');
    writeFileSync(pwFile, `${saved.adminPassword}\n`, { mode: 0o600 });
    chmodSync(pwFile, 0o600);
    console.log(`Generated an admin password. Read it with: docker compose exec app cat ${pwFile}`);
    changed = true;
  }
  if (changed) { writeFileSync(file, JSON.stringify(saved), { mode: 0o600 }); chmodSync(file, 0o600); }
  if (!env.ENCRYPTION_KEY?.trim()) env.ENCRYPTION_KEY = saved.encryptionKey;
  if (!env.ADMIN_PASSWORD?.trim()) env.ADMIN_PASSWORD = saved.adminPassword;
}
