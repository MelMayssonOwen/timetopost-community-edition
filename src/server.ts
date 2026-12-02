import { serve } from '@hono/node-server';
import { loadConfig } from './config.js';
import { Vault } from './crypto.js';
import { ensureSecrets } from './secrets.js';
import { openDb } from './db.js';
import type { Ctx } from './networks/types.js';
import { Worker } from './scheduler.js';
import { Store } from './store.js';
import { createApp } from './web/app.js';

async function main() {
  ensureSecrets(process.env);
  const config = loadConfig();
  const vault = new Vault(config.encryptionKey);
  const db = await openDb(config.databaseUrl);
  const store = new Store(db, vault);
  const ctx: Ctx = { baseUrl: config.baseUrl, env: config.env, fetch: globalThis.fetch };

  const worker = config.worker ? new Worker({ store, ctx, maxLatenessMs: config.maxLatenessMs }) : undefined;
  worker?.start(config.pollIntervalMs);

  const app = createApp({ config, store, vault, ctx, worker });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: '0.0.0.0' });
  console.log(`TimeToPost Community listening on port ${config.port} (${db.kind}, worker ${worker ? 'on' : 'off'})`);

  const shutdown = async () => {
    server.close();
    await worker?.stop();
    await db.close().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : 'Startup failed.');
  process.exit(1);
});
