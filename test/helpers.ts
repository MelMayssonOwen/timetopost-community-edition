import { randomBytes } from 'node:crypto';
import { Vault } from '../src/crypto.js';
import { openDb, type Db } from '../src/db.js';
import type { Ctx, Network, PublishInput, PublishResult } from '../src/networks/types.js';
import { Store } from '../src/store.js';

export async function setup(url = 'sqlite::memory:') {
  const db: Db = await openDb(url);
  const vault = new Vault(randomBytes(32));
  const store = new Store(db, vault);
  return { db, vault, store };
}

export function fakeNetwork(overrides: Partial<Network> = {}) {
  const calls: PublishInput[] = [];
  let next: () => Promise<PublishResult> | PublishResult = () => ({ ok: true, remoteId: `r${calls.length}`, url: `https://example.test/p/${calls.length}` });
  const network: Network = {
    id: 'fake', label: 'Fake', kind: 'token', connectHelp: '', textLimit: 500, image: 'optional',
    validate: () => [],
    publish: async (_creds, input) => { calls.push(input); return next(); },
    ...overrides,
  };
  return { network, calls, respond(fn: typeof next) { next = fn; } };
}

export const ctx: Ctx = { baseUrl: 'http://localhost:3000', env: {}, fetch: (async () => { throw new Error('no network in tests'); }) as any };

export async function addAccount(store: Store, network = 'fake', externalId = 'acct-1') {
  return store.saveAccount(network, { externalId, displayName: 'Test account', credentials: { token: 'secret-value' } });
}

/** Builds a fetch stub from a list of handlers matched by URL substring. */
export function stubFetch(routes: [string, (init: RequestInit) => { status: number; body: unknown; headers?: Record<string, string> }][]) {
  const seen: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit = {}) => {
    seen.push({ url, init });
    const route = routes.find(([match]) => url.includes(match));
    if (!route) throw new Error(`unexpected fetch ${url}`);
    const r = route[1](init);
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as unknown as typeof fetch;
  return { impl, seen };
}
