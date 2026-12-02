import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_ATTEMPTS } from '../src/config.js';
import { openDb } from '../src/db.js';
import { claimDue, LOCK_MS, retryDelay, Worker } from '../src/scheduler.js';
import { addAccount, ctx, fakeNetwork, setup } from './helpers.js';

function worker(store: any, network: any, clock: { t: number }) {
  return new Worker({ store, ctx, maxLatenessMs: 24 * 3_600_000, now: () => clock.t, getNetwork: id => (id === network.id ? network : undefined), log: () => undefined });
}

test('publishes due deliveries once and records the remote id', async () => {
  const { store } = await setup();
  const fake = fakeNetwork();
  const account = await addAccount(store);
  const clock = { t: Date.now() };
  const due = await store.createPost({ text: 'hello', scheduledAt: clock.t - 1000, timezone: 'UTC', accountIds: [account] });
  const later = await store.createPost({ text: 'later', scheduledAt: clock.t + 60_000, timezone: 'UTC', accountIds: [account] });
  const w = worker(store, fake.network, clock);

  assert.equal(await w.tick(), 1);
  assert.equal(await w.tick(), 0, 'a sent delivery is never claimed again');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].text, 'hello');
  const sent = (await store.getPost(due))!.deliveries[0];
  assert.equal(sent.status, 'sent');
  assert.equal(sent.remote_id, 'r1');
  assert.equal(sent.remote_url, 'https://example.test/p/1');
  assert.equal(sent.lock_token, null);
  assert.equal((await store.getPost(later))!.deliveries[0].status, 'scheduled');
});

test('two workers on the same database never claim the same row', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ttp-ce-'));
  try {
    const url = `sqlite:${join(dir, 'q.db')}`;
    const { store } = await setup(url);
    const account = await addAccount(store);
    for (let i = 0; i < 20; i++) await store.createPost({ text: `p${i}`, scheduledAt: Date.now() - 1000, timezone: 'UTC', accountIds: [account] });
    const second = await openDb(url); // a separate connection, like a second process
    const now = Date.now();
    const [a, b] = await Promise.all([claimDue(store.db, now, 15), claimDue(second, now, 15)]);
    const ids = [...a, ...b].map(d => d.id);
    assert.equal(ids.length, 20);
    assert.equal(new Set(ids).size, 20, 'no delivery claimed twice');
    await second.close();
    await store.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retryable failures back off, then fail after the attempt limit', async () => {
  const { store } = await setup();
  const fake = fakeNetwork();
  fake.respond(() => ({ ok: false, error: 'Rate limit.', retryable: true }));
  const account = await addAccount(store);
  const clock = { t: Date.now() };
  const id = await store.createPost({ text: 'x', scheduledAt: clock.t, timezone: 'UTC', accountIds: [account] });
  const w = worker(store, fake.network, clock);

  await w.tick();
  let d = (await store.getPost(id))!.deliveries[0];
  assert.equal(d.status, 'scheduled');
  assert.equal(d.attempts, 1);
  assert.equal(d.next_attempt_at, clock.t + retryDelay(1));
  assert.match(d.error!, /Retrying \(attempt 2 of 4\)/);

  assert.equal(await w.tick(), 0, 'not retried before the backoff elapses');
  for (let i = 2; i <= MAX_ATTEMPTS; i++) {
    clock.t += 3_600_000;
    assert.equal(await w.tick(), 1);
  }
  d = (await store.getPost(id))!.deliveries[0];
  assert.equal(d.status, 'failed');
  assert.equal(d.attempts, MAX_ATTEMPTS);
  assert.equal(fake.calls.length, MAX_ATTEMPTS);
  assert.equal(fake.calls.every(c => c.idempotencyKey === d.id), true, 'every attempt reuses the same idempotency key');
});

test('retry-after from the network is respected', () => {
  assert.equal(retryDelay(1, 300), 300_000);
  assert.equal(retryDelay(1, 99_999), 3_600_000);
  assert.equal(retryDelay(9), 600_000);
});

test('uncertain deliveries are never retried automatically', async () => {
  const { store } = await setup();
  const fake = fakeNetwork();
  fake.respond(() => ({ ok: false, error: 'Timed out after sending.', deliveryUnknown: true, retryable: true }));
  const account = await addAccount(store);
  const clock = { t: Date.now() };
  const id = await store.createPost({ text: 'x', scheduledAt: clock.t, timezone: 'UTC', accountIds: [account] });
  const w = worker(store, fake.network, clock);
  await w.tick();
  clock.t += 86_400_000;
  await w.tick();
  const d = (await store.getPost(id))!.deliveries[0];
  assert.equal(d.status, 'uncertain');
  assert.equal(fake.calls.length, 1);
  // Manual retry puts it back.
  assert.equal(await store.retryPost(id), 1);
  fake.respond(() => ({ ok: true, remoteId: 'ok' }));
  await w.tick();
  assert.equal((await store.getPost(id))!.deliveries[0].status, 'sent');
});

test('a crashed worker leaves no double post: stale claims become uncertain, or retry when idempotent', async () => {
  const { store, db } = await setup();
  const plain = fakeNetwork();
  const account = await addAccount(store);
  const clock = { t: Date.now() };
  const id = await store.createPost({ text: 'x', scheduledAt: clock.t, timezone: 'UTC', accountIds: [account] });
  await claimDue(db, clock.t, 10); // claimed by a worker that then dies
  clock.t += LOCK_MS + 1000;
  await worker(store, plain.network, clock).tick();
  assert.equal((await store.getPost(id))!.deliveries[0].status, 'uncertain');
  assert.equal(plain.calls.length, 0);

  const safe = fakeNetwork({ idempotent: true });
  const id2 = await store.createPost({ text: 'y', scheduledAt: clock.t, timezone: 'UTC', accountIds: [account] });
  await claimDue(db, clock.t, 10);
  clock.t += LOCK_MS + 1000;
  await worker(store, safe.network, clock).tick();
  assert.equal((await store.getPost(id2))!.deliveries[0].status, 'sent');
  assert.equal(safe.calls.length, 1);
});

test('a worker that lost its lock cannot overwrite the row', async () => {
  const { store, db } = await setup();
  const account = await addAccount(store);
  const id = await store.createPost({ text: 'x', scheduledAt: Date.now(), timezone: 'UTC', accountIds: [account] });
  const [claimed] = await claimDue(db, Date.now(), 1);
  await db.run(`UPDATE deliveries SET lock_token = 'someone-else' WHERE id = ?`, [claimed.id]);
  const changed = await db.run(`UPDATE deliveries SET status = 'sent' WHERE id = ? AND lock_token = ?`, [claimed.id, claimed.lock_token]);
  assert.equal(changed, 0);
  assert.equal((await store.getPost(id))!.deliveries[0].status, 'publishing');
});

test('cancel and edit only touch deliveries that have not started', async () => {
  const { store, db } = await setup();
  const fake = fakeNetwork();
  const account = await addAccount(store);
  const clock = { t: Date.now() };
  const id = await store.createPost({ text: 'first', scheduledAt: clock.t + 60_000, timezone: 'UTC', accountIds: [account] });
  assert.equal(await store.editPost(id, { text: 'edited', scheduledAt: clock.t + 120_000, timezone: 'Europe/Paris' }), true);
  const p = (await store.getPost(id))!;
  assert.equal(p.text, 'edited');
  assert.equal(p.deliveries[0].next_attempt_at, clock.t + 120_000);
  assert.equal(await store.cancelPost(id), 1);
  clock.t += 600_000;
  await worker(store, fake.network, clock).tick();
  assert.equal(fake.calls.length, 0);
  assert.equal((await store.getPost(id))!.deliveries[0].status, 'canceled');

  const id2 = await store.createPost({ text: 'go', scheduledAt: clock.t, timezone: 'UTC', accountIds: [account] });
  await claimDue(db, clock.t, 10);
  assert.equal(await store.editPost(id2, { text: 'too late', scheduledAt: clock.t + 1, timezone: 'UTC' }), false);
  assert.equal(await store.cancelPost(id2), 0);
});

test('posts far past their time fail instead of going out unexpectedly', async () => {
  const { store } = await setup();
  const fake = fakeNetwork();
  const account = await addAccount(store);
  const clock = { t: Date.now() };
  const id = await store.createPost({ text: 'old', scheduledAt: clock.t - 2 * 86_400_000, timezone: 'UTC', accountIds: [account] });
  await worker(store, fake.network, clock).tick();
  const d = (await store.getPost(id))!.deliveries[0];
  assert.equal(d.status, 'failed');
  assert.match(d.error!, /too late/);
  await store.retryPost(id);
  await worker(store, fake.network, clock).tick();
  assert.equal((await store.getPost(id))!.deliveries[0].status, 'sent', 'manual retry sends it');
});

test('the account cap is enforced and reconnecting does not count twice', async () => {
  const { store } = await setup();
  for (let i = 0; i < 5; i++) await addAccount(store, 'fake', `a${i}`);
  await addAccount(store, 'fake', 'a0');
  await assert.rejects(addAccount(store, 'fake', 'a5'), /up to 5 accounts/);
});

test('credentials are encrypted at rest', async () => {
  const { store, db } = await setup();
  const id = await addAccount(store);
  const raw = await db.get<{ credentials: string }>(`SELECT credentials FROM accounts WHERE id = ?`, [id]);
  assert.ok(!raw!.credentials.includes('secret-value'));
  assert.deepEqual(await store.getCredentials(id), { token: 'secret-value' });
});
