import { bluesky } from './bluesky.js';
import { devto, ghost, wordpress, writeas } from './blogs.js';
import { mastodon, pixelfed } from './mastodon.js';
import { buttondown, whop } from './newsletters.js';
import { linkedin, threads, tumblr, x } from './oauth.js';
import { telegram } from './telegram.js';
import type { Network } from './types.js';

export const NETWORKS: Network[] = [
  telegram, bluesky, mastodon, pixelfed, wordpress, ghost, devto, writeas, buttondown, whop,
  x, linkedin, threads, tumblr,
];

const byId = new Map(NETWORKS.map(n => [n.id, n]));

export function getNetwork(id: string): Network | undefined {
  return byId.get(id);
}
