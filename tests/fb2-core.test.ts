// Fix Batch 2 — worker W1 (server core): FPA-01 M1/M2/M3.
//  M1: a real per-request deadline (Fastify's requestTimeout only bounds
//      RECEIVING a request) — installRequestDeadline destroys the socket
//      when a handler overruns it.
//  M2: POOL_MAX env knob + pool stats on /healthz, pool-acquire timeouts
//      mapped to 503 + Retry-After, and the authenticated staff
//      record-external-payment route excluded from the guest pay bucket.
//  M3: billing / token-refresh sweeps run under a try-advisory-lock so a
//      second instance SKIPS the run instead of duplicating it.
// Run: PG_MEM=1 npx tsx --test tests/fb2-core.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = '<MASKED_SECRET_001>';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { buildApp, installRequestDeadline, isPoolTimeoutError } = await import('../src/index.js');
const { config } = await import('../src/config.js');
const { getPoolStats, tryWithAdvisoryLock } = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');

const STAFF = { authorization: `Bearer ${process.env.STAFF_API_TOKEN}` };

describe('FPA-01 M1 — installRequestDeadline', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let bare: any;
  let base = '';

  before(async () => {
    bare = Fastify({ logger: false });
    installRequestDeadline(bare, 150);
    bare.get('/hang', async () => new Promise<never>(() => { /* never resolves */ }));
    bare.get('/fast', async () => ({ ok: true }));
    await bare.listen({ port: 0, host: '127.0.0.1' });
    const addr = bare.server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  after(async () => {
    await bare.close().catch(() => undefined);
  });

  it('a fast handler is unaffected by the deadline', async () => {
    const res = await fetch(`${base}/fast`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  });

  it('a hanging handler has its socket destroyed at ~the deadline', async () => {
    const started = Date.now();
    await assert.rejects(fetch(`${base}/hang`));
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 100, `aborted too early (${elapsed}ms) — not the 150ms deadline`);
    assert.ok(elapsed < 5_000, `aborted too late (${elapsed}ms) — deadline did not fire promptly`);
  });
});

describe('FPA-01 M2 — config knobs', () => {
  it('POOL_MAX / REQUEST_DEADLINE_MS default to 10 / 30000', () => {
    assert.equal(config.poolMax, 10);
    assert.equal(config.requestDeadlineMs, 30_000);
  });
});

describe('FPA-01 M2/M3 — app-level behaviour (pg-mem)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;

  before(async () => {
    await migrate();
    app = await buildApp({ logger: false });
    // Test-only route: simulates a pg pool-acquire failure surfacing from
    // a handler (pg raises it as a bare "timeout expired" Error).
    app.get('/__fb2_pool_timeout', async () => {
      throw new Error('timeout expired');
    });
  });

  after(async () => {
    await app.close().catch(() => undefined);
  });

  it('M2b: /healthz includes pool stats', async () => {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(typeof body.pool.total, 'number');
    assert.equal(typeof body.pool.idle, 'number');
    assert.equal(typeof body.pool.waiting, 'number');
    assert.equal(body.pool.max, config.poolMax);
  });

  it('M2b: getPoolStats() reports the configured max and numeric counts', async () => {
    const stats = await getPoolStats();
    assert.equal(stats.max, 10);
    assert.ok(Number.isFinite(stats.total) && Number.isFinite(stats.idle) && Number.isFinite(stats.waiting));
  });

  it('M2c / FB2-C M1: isPoolTimeoutError matches the REAL pg-pool messages (from the installed pg-pool source)', () => {
    // The strings below are copied from the installed
    // node_modules/pg-pool/index.js — NOT synthetic fixtures:
    //  - a queued acquire past connectionTimeoutMillis:
    //    new Error('timeout exceeded when trying to connect')
    //  - a connect-phase timeout:
    //    new Error('Connection terminated due to connection timeout')
    // The original test threw only 'timeout expired' (the bare-Client
    // shape), which proved the regex matched its own fixture while the
    // real Pool saturation message went unmatched (FB2-C M1).
    assert.equal(isPoolTimeoutError(new Error('timeout exceeded when trying to connect')), true, 'pg-pool queued-acquire timeout');
    assert.equal(isPoolTimeoutError(new Error('Connection terminated due to connection timeout')), true, 'pg-pool connect-phase timeout');
    assert.equal(isPoolTimeoutError(new Error('timeout expired')), true, 'bare-Client shape kept');
    assert.equal(isPoolTimeoutError(new Error('some other failure')), false);
    assert.equal(isPoolTimeoutError({}), false);
  });

  it('M2c: a pool-acquire timeout surfaces as 503 + Retry-After, not 500', async () => {
    const res = await app.inject({ method: 'GET', url: '/__fb2_pool_timeout' });
    assert.equal(res.statusCode, 503);
    assert.equal(res.headers['retry-after'], '2');
    assert.equal(res.json().code, 'pool_timeout');
  });

  it('M2d: staff record-external-payment uses the GENERAL bucket, not the guest pay bucket', async () => {
    // The limiter stamps X-RateLimit-Limit with its bucket max: general is
    // 200/min, pay is 20/min. 25 staff calls (over the pay max) must
    // never see a 429 — a venue's cashier cannot starve guest payments.
    for (let i = 0; i < 25; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/checks/FB2NOPE/record-external-payment',
        headers: STAFF,
        payload: {},
      });
      assert.notEqual(res.statusCode, 429, `staff call ${i + 1} was rate-limited by the pay bucket`);
      assert.equal(res.headers['x-ratelimit-limit'], '200');
    }
  });

  it('M2d: the guest pay route still uses the tight PAY bucket', async () => {
    // Non-limited pay calls pass on to the route's per-token preHandler
    // limiter, which re-stamps X-RateLimit-Limit with its own max (30) —
    // so the pay bucket proves itself by 429ing the 21st call, with the
    // 429 response itself stamped with the pay bucket's limit (20).
    let saw429 = false;
    for (let i = 0; i < 21; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/checks/FB2NOPE/pay',
        payload: {},
      });
      if (res.statusCode === 429) {
        saw429 = true;
        assert.equal(res.headers['x-ratelimit-limit'], '20');
      }
    }
    assert.ok(saw429, 'guest pay bucket (20/min) never limited after 21 calls');
  });

  it('M3: tryWithAdvisoryLock runs the sweep body and returns its result (pg-mem: runIfUnsupported)', async () => {
    // pg-mem has no advisory locks; with runIfUnsupported the acquisition
    // failure path runs the body unlocked (the established F5-4 pattern).
    // On real Postgres the same call returns null when another instance
    // holds the lock, and the sweep invocation in index.ts skips the run.
    let ran = 0;
    const out = await tryWithAdvisoryLock(
      'fb2-test-sweep',
      async () => {
        ran++;
        return 'done';
      },
      { runIfUnsupported: true },
    );
    assert.equal(ran, 1);
    assert.equal(out, 'done');
  });
});
