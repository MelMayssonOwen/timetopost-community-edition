export type Credentials = Record<string, any>;

export interface Field {
  name: string;
  label: string;
  type?: 'text' | 'password' | 'url' | 'select';
  placeholder?: string;
  help?: string;
  optional?: boolean;
  options?: { value: string; label: string }[];
}

export interface ConnectResult {
  externalId: string;
  displayName: string;
  credentials: Credentials;
  options?: Record<string, unknown>;
}

export interface Image {
  bytes: Buffer;
  mime: string;
  /** Public URL of the image on this server (BASE_URL/media/<id>). */
  url: string;
}

export interface PublishInput {
  text: string;
  image?: Image;
  /** Stable per delivery. Networks that support idempotency use it to avoid duplicates on retry. */
  idempotencyKey: string;
  options: Record<string, unknown>;
  scheduledAt: number;
}

export type PublishResult =
  | { ok: true; remoteId: string; url?: string }
  | {
      ok: false;
      error: string;
      /** Safe to try again later (rate limit, outage before the request was accepted). */
      retryable?: boolean;
      retryAfterSeconds?: number;
      /** The request may have been accepted. Never retried automatically. */
      deliveryUnknown?: boolean;
    };

export interface Ctx {
  baseUrl: string;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
}

export interface OAuthStart { url: string; verifier?: string }

export interface Network {
  id: string;
  label: string;
  kind: 'token' | 'oauth';
  /** Short description of what one connection represents. */
  connectHelp: string;
  textLimit: number;
  image: 'none' | 'optional' | 'required';
  /** Retrying an interrupted publish cannot create a duplicate. */
  idempotent?: boolean;
  fields?: Field[];
  /** OAuth networks: env vars the self-hoster must set with their own developer app. */
  envVars?: string[];
  isConfigured?(ctx: Ctx): boolean;
  connect?(input: Record<string, string>, ctx: Ctx): Promise<ConnectResult>;
  oauthStart?(state: string, ctx: Ctx): OAuthStart;
  oauthCallback?(params: { code: string; verifier?: string }, ctx: Ctx): Promise<ConnectResult>;
  /** Returns new credentials when they were refreshed, or null when they are still good. */
  refresh?(creds: Credentials, ctx: Ctx): Promise<Credentials | null>;
  validate(input: { text: string; hasImage: boolean }): string[];
  publish(creds: Credentials, input: PublishInput, ctx: Ctx): Promise<PublishResult>;
}

export class NetworkError extends Error {
  constructor(message: string, readonly status = 0) { super(message); }
}

export function callbackUrl(ctx: Ctx, network: string): string {
  return `${ctx.baseUrl}/connect/${network}/callback`;
}

export function graphemes(text: string): number {
  return [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text)].length;
}

export function commonValidate(text: string, hasImage: boolean, n: Pick<Network, 'label' | 'textLimit' | 'image'>, count: (t: string) => number = t => [...t].length): string[] {
  const errors: string[] = [];
  if (!text.trim() && !(hasImage && n.image !== 'none')) errors.push(`${n.label} needs text.`);
  if (count(text) > n.textLimit) errors.push(`${n.label} allows ${n.textLimit} characters.`);
  if (hasImage && n.image === 'none') errors.push(`${n.label} posts are text only here. Remove the image or untick ${n.label}.`);
  if (!hasImage && n.image === 'required') errors.push(`${n.label} needs an image.`);
  return errors;
}

/** Splits "Title\nBody" for article networks. */
export function titleAndBody(text: string): { title: string; body: string } {
  const trimmed = text.trim();
  const newline = trimmed.search(/\r?\n/);
  if (newline < 0) return { title: trimmed.slice(0, 120), body: trimmed };
  return { title: trimmed.slice(0, newline).replace(/^#{1,6}\s+/, '').trim(), body: trimmed.slice(newline).trim() };
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Plain text to simple HTML paragraphs for blog networks. */
export function textToHtml(text: string): string {
  return text.split(/\n{2,}/).map(p => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('\n');
}
