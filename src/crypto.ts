import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Account credentials are stored with AES-256-GCM. The key comes from ENCRYPTION_KEY.
 * Format: v1.<iv>.<tag>.<ciphertext>, each part base64url.
 */
export class Vault {
  private readonly dataKey: Buffer;
  readonly sessionKey: Buffer;

  constructor(masterKey: Buffer) {
    if (masterKey.length !== 32) throw new Error('Encryption key must be 32 bytes.');
    this.dataKey = Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'ttp-ce credentials v1', 32));
    this.sessionKey = Buffer.from(hkdfSync('sha256', masterKey, Buffer.alloc(0), 'ttp-ce sessions v1', 32));
  }

  encrypt(value: unknown): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.dataKey, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return ['v1', iv, cipher.getAuthTag(), ciphertext].map(p => typeof p === 'string' ? p : p.toString('base64url')).join('.');
  }

  decrypt<T = Record<string, unknown>>(stored: string): T {
    const [version, iv, tag, ciphertext] = stored.split('.');
    if (version !== 'v1' || !iv || !tag || ciphertext === undefined) throw new Error('Unknown credential format.');
    const decipher = createDecipheriv('aes-256-gcm', this.dataKey, Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]);
    return JSON.parse(plain.toString('utf8')) as T;
  }

  /** Signs a short value (session or OAuth state). Output: <payload>.<mac>. */
  sign(payload: string): string {
    const body = Buffer.from(payload, 'utf8').toString('base64url');
    return `${body}.${createHmac('sha256', this.sessionKey).update(body).digest('base64url')}`;
  }

  verify(signed: string | undefined): string | null {
    if (!signed) return null;
    const dot = signed.lastIndexOf('.');
    if (dot <= 0) return null;
    const body = signed.slice(0, dot);
    const mac = Buffer.from(signed.slice(dot + 1), 'base64url');
    const expected = createHmac('sha256', this.sessionKey).update(body).digest();
    if (mac.length !== expected.length || !timingSafeEqual(mac, expected)) return null;
    return Buffer.from(body, 'base64url').toString('utf8');
  }
}

export function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', 'compare').update(a).digest();
  const hb = createHmac('sha256', 'compare').update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}
