import { createHash } from 'node:crypto';
import { classifyFailure, request } from './http.js';
import { commonValidate, Network, NetworkError, PublishResult } from './types.js';

/** Buttondown and Whop, ported from the TimeToPost providers. */

const SUBJECT_LIMIT = 200;

function subjectFrom(text: string): string {
  const first = text.split('\n').map(l => l.trim()).find(Boolean) || '';
  const plain = first.replace(/^[#>*\-\s]+/, '').replace(/[*_`]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();
  return plain.length > SUBJECT_LIMIT ? plain.slice(0, SUBJECT_LIMIT - 1).trimEnd() + '...' : plain;
}

export const buttondown: Network = {
  id: 'buttondown', label: 'Buttondown', kind: 'token', textLimit: 100_000, image: 'none',
  connectHelp: 'Copy your API key from Buttondown, Settings, API. The first line of a post becomes the email subject. Posts are sent to your subscribers.',
  fields: [{ name: 'apiKey', label: 'API key', type: 'password' }],
  validate({ text, hasImage }) {
    const errors = commonValidate(text, hasImage, this);
    if (/^\s*---\s*\n/.test(text)) errors.push('Buttondown rejects text that starts with a --- block.');
    if (text.trim() && !subjectFrom(text)) errors.push('Buttondown needs a subject on the first line.');
    return errors;
  },
  async connect(input, ctx) {
    const apiKey = (input.apiKey || '').trim();
    if (!/^[\x21-\x7e]{8,4096}$/.test(apiKey)) throw new NetworkError('Enter a valid Buttondown API key.');
    const r = await request(ctx.fetch, 'https://api.buttondown.com/v1/newsletters', { headers: { Authorization: `Token ${apiKey}` }, timeoutMs: 15_000 });
    const newsletter = Array.isArray(r.data?.results) ? r.data.results[0] : undefined;
    if (r.status !== 200 || typeof newsletter?.id !== 'string') throw new NetworkError(r.status === 401 || r.status === 403 ? 'Buttondown rejected the API key.' : `Could not verify the Buttondown key (HTTP ${r.status}).`, r.status);
    return { externalId: newsletter.id, displayName: newsletter.name || newsletter.username || newsletter.id, credentials: { apiKey } };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    const payload = { subject: subjectFrom(input.text), body: input.text, status: 'about_to_send' };
    // Same content always maps to the same key, so a repeated request cannot send twice.
    const idem = createHash('sha256').update(`${input.idempotencyKey}:${JSON.stringify(payload)}`).digest('hex').slice(0, 64);
    try {
      const r = await request(ctx.fetch, 'https://api.buttondown.com/v1/emails', { headers: { Authorization: `Token ${creds.apiKey}`, 'X-Idempotency-Key': idem }, json: payload });
      if ((r.status === 200 || r.status === 201) && typeof r.data?.id === 'string') return { ok: true, remoteId: r.data.id, url: typeof r.data.absolute_url === 'string' ? r.data.absolute_url : undefined };
      return classifyFailure(r.status, 'Buttondown', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'Buttondown did not confirm the email. Check your archive before retrying.', deliveryUnknown: true }; }
  },
};

export const whop: Network = {
  id: 'whop', label: 'Whop', kind: 'token', textLimit: 20_000, image: 'none',
  connectHelp: 'Create a company API key in Whop with forum:read and forum:post:create, then paste it with the forum experience ID (exp_...).',
  fields: [
    { name: 'apiKey', label: 'API key', type: 'password' },
    { name: 'experienceId', label: 'Forum experience ID', placeholder: 'exp_...' },
  ],
  validate({ text, hasImage }) { return commonValidate(text, hasImage, this); },
  async connect(input, ctx) {
    const apiKey = (input.apiKey || '').trim();
    const experienceId = (input.experienceId || '').trim();
    if (!/^[\x21-\x7e]{1,4096}$/.test(apiKey) || !/^exp_[A-Za-z0-9]{1,128}$/.test(experienceId)) throw new NetworkError('Enter a Whop API key and an experience ID starting with exp_.');
    const r = await request(ctx.fetch, `https://api.whop.com/api/v1/forums/${experienceId}`, { headers: { Authorization: `Bearer ${apiKey}` }, timeoutMs: 15_000 });
    if (r.status !== 200 || r.data?.experience?.id !== experienceId) throw new NetworkError(r.status === 401 ? 'Whop rejected the API key.' : `Could not verify the Whop forum (HTTP ${r.status}).`, r.status);
    return { externalId: experienceId, displayName: r.data.experience.name || experienceId, credentials: { apiKey, experienceId } };
  },
  async publish(creds, input, ctx): Promise<PublishResult> {
    try {
      // Whop documents no idempotency key for this call, so it is never retried blindly.
      const r = await request(ctx.fetch, 'https://api.whop.com/api/v1/forum_posts', {
        headers: { Authorization: `Bearer ${creds.apiKey}` }, json: { experience_id: creds.experienceId, content: input.text, is_mention: false },
      });
      if ((r.status === 200 || r.status === 201) && typeof r.data?.id === 'string') return { ok: true, remoteId: r.data.id };
      return classifyFailure(r.status, 'Whop', r.headers.get('retry-after'));
    } catch { return { ok: false, error: 'Whop did not confirm the post. Check the forum before retrying.', deliveryUnknown: true }; }
  },
};
