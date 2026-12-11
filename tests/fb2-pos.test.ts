// Fix Batch 2 — POS adapters/framework (worker W10).
//
//  FPA-13 M1  token refresh dispatches by pos_type: Clover credentials
//             (expiry + refresh token stored at OAuth connect) get a
//             renewal path — on-demand via ensureFreshPosToken and in
//             the refreshExpiringTokens backstop sweep.
//  FB2-C M2   the Clover refresh uses Clover's DOCUMENTED refresh
//             endpoint (POST /oauth/v2/refresh, client_id +
//             refresh_token only) — not the /oauth/v2/token code
//             exchange the original fix (and its circular mock) used.
//  FPA-13 M2  a failed refresh records an exponential backoff (5 min,
//             doubling, 1h cap): subsequent calls return the stale token
//             WITHOUT re-attempting a blocking refresh; success clears it.
//  FPA-14 M1  registry.isPosEnabled: POS_ENABLED_TYPES allow-list,
//             default (unset) = square only. Existing-location adapter
//             resolution is unaffected (getAdapter still resolves all).
//  FPA-14 M2  Helcim getCardConfig: no server-side session cache — every
//             call initializes a FRESH HelcimPay session/token.
//  FPA-14 M3  Shopify parseWebhookEvent emits the composite check ref
//             "<shop>:<draftId>" (shop from X-Shopify-Shop-Domain), the
//             same format listOpenChecks/createCheck store.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-pos.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

process.env.PG_MEM = '1';
process.env.SQUARE_APP_ID = 'sq0idp-fb2';
process.env.SQUARE_APP_SECRET = 'sq-secret-fb2';
process.env.CLOVER_APP_ID = 'clover-app-fb2';
process.env.CLOVER_APP_SECRET = 'clover-secret-fb2';
process.env.SHOPIFY_WEBHOOK_SECRET = 'shopify-secret-fb2';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { encryptSecret, decryptSecret } = await import('../src/crypto.js');
const { isPosEnabled, getAdapter } = await import('../src/services/pos/registry.js');
const {
  ensureFreshPosToken,
  refreshExpiringTokens,
  refreshPosMerchant,
  getRefreshBackoff,
  resetRefreshBackoff,
  refreshBackoffState,
  getPendingPersist,
  resetPendingPersist,
  PERSIST_RETRY_DELAYS_MS,
  __setPersistExecutorForTests,
} = await import('../src/services/pos/token-refresh.js');
const { helcimAdapter } = await import('../src/services/pos/helcim.js');
const { shopifyAdapter } = await import('../src/services/pos/shopify.js');

// ---- fetch mock -------------------------------------------------------------
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

let squareOAuthBehavior: 'ok' | 'fail' = 'ok';
let squareOAuthCalls = 0;
let cloverOAuthCalls = 0;
const cloverOAuthBodies: Record<string, unknown>[] = [];
let helcimInitCalls = 0;

const origFetch = globalThis.fetch;
function installFetch() {
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    // Clover REFRESH endpoint (FB2-C M2: /oauth/v2/refresh — NOT the
    // /oauth/v2/token code-exchange endpoint the circular mock used to
    // assert; the mock now asserts the DOCUMENTED endpoint, so a
    // regression to the wrong URL fails the call count assertions).
    if (url.includes('apisandbox.dev.clover.com/oauth/v2/refresh')) {
      cloverOAuthCalls++;
      cloverOAuthBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return json({
        access_token: 'cl-FRESH-token',
        refresh_token: 'cl-FRESH-refresh',
        access_token_expiration: Math.floor(new Date('2099-01-01T00:00:00Z').getTime() / 1000),
      });
    }
    // Square token endpoint.
    if (url.includes('/oauth2/token')) {
      squareOAuthCalls++;
      if (squareOAuthBehavior === 'fail') return json({ errors: [{ code: 'BAD', detail: 'nope' }] }, 400);
      return json({ access_token: 'sq-FRESH-token', refresh_token: 'sq-FRESH-refresh', expires_at: '2099-01-01T00:00:00Z' });
    }
    // HelcimPay initialize: a NEW checkout token per call.
    if (url.includes('api.helcim.com/v2/helcim-pay/initialize')) {
      helcimInitCalls++;
      return json({ checkoutToken: `checkout-token-${helcimInitCalls}` });
    }
    return json({ error: `unmocked fetch: ${url}` }, 500);
  }) as typeof fetch;
}

async function seedCredential(posType: 'square' | 'clover', suffix: string, expiresAt: string): Promise<string> {
  const merchantId = randomUUID();
  await query(
    `INSERT INTO merchants(id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc, token_expires_at)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [merchantId, posType, `ext-${suffix}`, encryptSecret(`${posType}-OLD-token`), encryptSecret(`${posType}-OLD-refresh`), expiresAt],
  );
  await query(
    `INSERT INTO pos_credentials(id, merchant_id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc, token_expires_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [randomUUID(), merchantId, posType, `ext-${suffix}`, encryptSecret(`${posType}-OLD-token`), encryptSecret(`${posType}-OLD-refresh`), expiresAt],
  );
  return merchantId;
}

async function storedRefreshEnc(merchantId: string): Promise<string> {
  const cred = await query<{ refresh_token_enc: string }>(
    `SELECT refresh_token_enc FROM pos_credentials WHERE merchant_id = $1`,
    [merchantId],
  );
  return cred.rows[0].refresh_token_enc;
}

// ---------------------------------------------------------------------------
describe('FPA-14 M1: isPosEnabled allow-list', () => {
  after(() => { delete process.env.POS_ENABLED_TYPES; });

  it('defaults to square-only when POS_ENABLED_TYPES is unset', () => {
    delete process.env.POS_ENABLED_TYPES;
    assert.equal(isPosEnabled('square'), true);
    assert.equal(isPosEnabled('clover'), false);
    assert.equal(isPosEnabled('shopify'), false);
    assert.equal(isPosEnabled('helcim'), false);
  });

  it('honours a comma-separated env override (trimmed, case-insensitive)', () => {
    process.env.POS_ENABLED_TYPES = 'square, clover ,HELCIM';
    assert.equal(isPosEnabled('square'), true);
    assert.equal(isPosEnabled('clover'), true);
    assert.equal(isPosEnabled('helcim'), true);
    assert.equal(isPosEnabled('shopify'), false);
  });

  it('an env list without square disables square for NEW onboarding', () => {
    process.env.POS_ENABLED_TYPES = 'clover';
    assert.equal(isPosEnabled('square'), false);
    assert.equal(isPosEnabled('clover'), true);
  });

  it('existing-location adapter resolution still works for all registered types', () => {
    process.env.POS_ENABLED_TYPES = 'square';
    // The allow-list gates new onboarding only; getAdapter is untouched.
    assert.equal(getAdapter('clover').posType, 'clover');
    assert.equal(getAdapter('shopify').posType, 'shopify');
    assert.equal(getAdapter('helcim').posType, 'helcim');
    delete process.env.POS_ENABLED_TYPES;
  });
});

// ---------------------------------------------------------------------------
describe('FPA-13 M1/M2: token refresh dispatch + backoff', () => {
  before(async () => {
    installFetch();
    await migrate();
    resetRefreshBackoff();
  });
  after(() => { globalThis.fetch = origFetch; });

  it('FPA-13 M2: a failed refresh backs off — the next call does NOT re-attempt and returns the stale token', async () => {
    squareOAuthBehavior = 'fail';
    const merchantId = await seedCredential('square', 'backoff', '2020-01-01T00:00:00Z');
    const enc = await storedRefreshEnc(merchantId);
    const callsBefore = squareOAuthCalls;

    const out1 = await ensureFreshPosToken({
      posType: 'square', merchantId, currentToken: 'square-OLD-token',
      refreshTokenEnc: enc, expiresAt: '2020-01-01T00:00:00Z',
    });
    assert.equal(out1, 'square-OLD-token');
    assert.equal(squareOAuthCalls, callsBefore + 1, 'first call attempted one refresh');
    const backoff = getRefreshBackoff(merchantId, 'square');
    assert.ok(backoff, 'failure recorded a backoff entry');
    assert.equal(backoff.failures, 1);
    assert.ok(backoff.nextAttemptAt > Date.now(), 'backoff window is in the future');
    assert.ok(backoff.nextAttemptAt - backoff.lastFailureAt <= 5 * 60_000, 'first backoff is at most the 5-minute base');

    const out2 = await ensureFreshPosToken({
      posType: 'square', merchantId, currentToken: 'square-OLD-token',
      refreshTokenEnc: enc, expiresAt: '2020-01-01T00:00:00Z',
    });
    assert.equal(out2, 'square-OLD-token', 'stale token returned while backed off');
    assert.equal(squareOAuthCalls, callsBefore + 1, 'no second blocking refresh attempt during backoff');
  });

  it('FPA-13 M2: a success after the backoff window clears the backoff and persists the fresh token', async () => {
    const merchantId = (await query<{ merchant_id: string }>(
      `SELECT merchant_id FROM pos_credentials WHERE external_merchant_ref = 'ext-backoff'`,
    )).rows[0].merchant_id;
    // Simulate the backoff window having elapsed.
    const entry = getRefreshBackoff(merchantId, 'square');
    assert.ok(entry);
    entry.nextAttemptAt = Date.now() - 1;
    squareOAuthBehavior = 'ok';
    const enc = await storedRefreshEnc(merchantId);
    const out = await ensureFreshPosToken({
      posType: 'square', merchantId, currentToken: 'square-OLD-token',
      refreshTokenEnc: enc, expiresAt: '2020-01-01T00:00:00Z',
    });
    assert.equal(out, 'sq-FRESH-token');
    assert.equal(getRefreshBackoff(merchantId, 'square'), undefined, 'success cleared the backoff');
    const after = await query<{ access_token_enc: string }>(
      `SELECT access_token_enc FROM pos_credentials WHERE merchant_id = $1`,
      [merchantId],
    );
    assert.equal(decryptSecret(after.rows[0].access_token_enc), 'sq-FRESH-token');
  });

  it('FPA-13 M1 / FB2-C M2: a Clover credential is refreshed via the documented /oauth/v2/refresh endpoint, client_id + refresh_token only', async () => {
    const merchantId = await seedCredential('clover', 'ondemand', '2020-01-01T00:00:00Z');
    const enc = await storedRefreshEnc(merchantId);
    const callsBefore = cloverOAuthCalls;
    const out = await ensureFreshPosToken({
      posType: 'clover', merchantId, currentToken: 'clover-OLD-token',
      refreshTokenEnc: enc, expiresAt: '2020-01-01T00:00:00Z',
    });
    assert.equal(out, 'cl-FRESH-token');
    assert.equal(cloverOAuthCalls, callsBefore + 1, 'the refresh hit /oauth/v2/refresh (a call to the old /oauth/v2/token URL would be unmocked and fail)');
    const body = cloverOAuthBodies[cloverOAuthBodies.length - 1];
    assert.equal(body.refresh_token, 'clover-OLD-refresh');
    assert.equal(body.client_id, 'clover-app-fb2');
    assert.equal(body.client_secret, undefined, 'the documented refresh call carries NO client_secret');
    assert.equal(body.grant_type, undefined, 'the documented refresh call carries NO grant_type');
    const after = await query<{ access_token_enc: string; refresh_token_enc: string }>(
      `SELECT access_token_enc, refresh_token_enc FROM pos_credentials WHERE merchant_id = $1`,
      [merchantId],
    );
    assert.equal(decryptSecret(after.rows[0].access_token_enc), 'cl-FRESH-token');
    assert.equal(decryptSecret(after.rows[0].refresh_token_enc), 'cl-FRESH-refresh');
  });

  it('FPA-13 M1: the backstop sweep refreshes a Clover credential expiring within 48h', async () => {
    const soon = new Date(Date.now() + 24 * 3600_000).toISOString();
    await seedCredential('clover', 'sweep', soon);
    const callsBefore = cloverOAuthCalls;
    const r = await refreshExpiringTokens();
    assert.ok(r.refreshed >= 1, `sweep refreshed at least the clover credential (got ${JSON.stringify(r)})`);
    assert.ok(cloverOAuthCalls > callsBefore, 'sweep hit the Clover token endpoint');
  });

  it('FPA-13 M2: resetRefreshBackoff clears all recorded state (test hook)', () => {
    refreshBackoffState.set('square:some-merchant', { failures: 3, lastFailureAt: Date.now(), nextAttemptAt: Date.now() + 60_000 });
    resetRefreshBackoff();
    assert.equal(refreshBackoffState.size, 0);
  });
});

// ---------------------------------------------------------------------------
describe('FB2-C round 3 (C-R2 M1): the persist gate — rowCount, schedule, stash', () => {
  before(async () => {
    installFetch();
    await migrate();
    resetRefreshBackoff();
    resetPendingPersist();
    squareOAuthBehavior = 'ok';
  });
  after(() => {
    __setPersistExecutorForTests(null);
    resetPendingPersist();
    resetRefreshBackoff();
    globalThis.fetch = origFetch;
  });

  /** Run fn with console.error captured; returns the logged lines. */
  async function capturingErrors<T>(fn: () => Promise<T>): Promise<{ out: T; errors: string[] }> {
    const errors: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' '));
    };
    try {
      const out = await fn();
      return { out, errors };
    } finally {
      console.error = orig;
    }
  }

  it('the persist retry schedule is 250 ms / 1 s / 3 s (not the old 50/100 ms)', () => {
    assert.deepEqual([...PERSIST_RETRY_DELAYS_MS], [250, 1_000, 3_000]);
  });

  it('persist retry succeeds after transient write failures — the provider is called ONCE, the WRITE is retried', async () => {
    const merchantId = await seedCredential('square', 'persist-transient', '2020-01-01T00:00:00Z');
    let attempts = 0;
    __setPersistExecutorForTests(async (sql, params) => {
      attempts++;
      if (attempts <= 2) throw new Error('simulated Neon blip');
      return query(sql, params);
    });
    const callsBefore = squareOAuthCalls;
    const started = Date.now();
    try {
      const out = await refreshPosMerchant('square', merchantId, 'square-OLD-refresh');
      const elapsed = Date.now() - started;
      assert.equal(out, 'sq-FRESH-token', 'the refresh reports success once a write lands');
      assert.equal(attempts, 3, 'two failed writes, the third landed');
      assert.equal(squareOAuthCalls, callsBefore + 1, 'the provider refresh ran exactly once — retries were writes, not refreshes');
      assert.ok(elapsed >= 1_000, `the 250 ms + 1 s schedule actually elapsed (${elapsed} ms), not the old ~150 ms window`);
      assert.equal(getPendingPersist(merchantId, 'square'), undefined, 'nothing left stashed after a landed write');
      assert.equal(getRefreshBackoff(merchantId, 'square'), undefined, 'success cleared the backoff');
      const after = await query<{ access_token_enc: string; refresh_token_enc: string }>(
        `SELECT access_token_enc, refresh_token_enc FROM pos_credentials WHERE merchant_id = $1`,
        [merchantId],
      );
      assert.equal(decryptSecret(after.rows[0].access_token_enc), 'sq-FRESH-token');
      assert.equal(decryptSecret(after.rows[0].refresh_token_enc), 'sq-FRESH-refresh');
    } finally {
      __setPersistExecutorForTests(null);
    }
  });

  it('total persist failure fires the CRITICAL branch and STASHES the pair instead of discarding it', async () => {
    const merchantId = await seedCredential('square', 'persist-total', '2020-01-01T00:00:00Z');
    let attempts = 0;
    __setPersistExecutorForTests(async () => {
      attempts++;
      throw new Error('database unreachable');
    });
    const callsBefore = squareOAuthCalls;
    try {
      const { out, errors } = await capturingErrors(() =>
        refreshPosMerchant('square', merchantId, 'square-OLD-refresh'),
      );
      assert.equal(out, null, 'no success is reported while the pair is unpersisted');
      assert.equal(attempts, 4, '1 initial attempt + 3 scheduled retries');
      assert.equal(squareOAuthCalls, callsBefore + 1, 'the provider refresh ran exactly once');
      const critical = errors.filter((l) => l.includes('CRITICAL'));
      assert.ok(critical.length >= 1, 'the CRITICAL credential-loss branch fired');
      assert.ok(critical[0].includes(merchantId), 'the CRITICAL log names the merchant');
      const stash = getPendingPersist(merchantId, 'square');
      assert.ok(stash, 'the fresh pair is stashed for a write-retry, NOT discarded');
      assert.equal(stash.fresh.accessToken, 'sq-FRESH-token');
      assert.equal(stash.fresh.refreshToken, 'sq-FRESH-refresh');
      assert.equal(stash.mintedFromRefreshToken, 'square-OLD-refresh');
      assert.ok(getRefreshBackoff(merchantId, 'square'), 'the failure recorded a backoff entry');
      const after = await query<{ access_token_enc: string }>(
        `SELECT access_token_enc FROM pos_credentials WHERE merchant_id = $1`,
        [merchantId],
      );
      assert.equal(decryptSecret(after.rows[0].access_token_enc), 'square-OLD-token', 'the stored row is untouched — nothing was persisted');
    } finally {
      __setPersistExecutorForTests(null);
    }
  });

  it('a ZERO-ROW persist update is a credential loss (CRITICAL + stash), never a silent "persisted"', async () => {
    const merchantId = await seedCredential('square', 'persist-zerorow', '2020-01-01T00:00:00Z');
    // The credential row disappears mid-refresh (disconnect/reconnect
    // race): the provider still answers, but the UPDATE matches 0 rows.
    await query(`DELETE FROM pos_credentials WHERE merchant_id = $1`, [merchantId]);
    const callsBefore = squareOAuthCalls;
    const { out, errors } = await capturingErrors(() =>
      refreshPosMerchant('square', merchantId, 'square-OLD-refresh'),
    );
    assert.equal(out, null, 'a zero-row update must not report success');
    assert.equal(squareOAuthCalls, callsBefore + 1, 'the provider refresh ran exactly once');
    assert.ok(
      errors.some((l) => l.includes('CRITICAL') && l.includes(merchantId)),
      'the zero-row update took the CRITICAL credential-loss path',
    );
    const stash = getPendingPersist(merchantId, 'square');
    assert.ok(stash, 'the pair is stashed — the old code called this "persisted" and threw the pair away');
    assert.equal(stash.fresh.accessToken, 'sq-FRESH-token');
    resetPendingPersist(merchantId, 'square');
    resetRefreshBackoff(merchantId, 'square');
  });

  it('the NEXT call retries the WRITE from the stash — the provider is NOT called again', async () => {
    const merchantId = await seedCredential('square', 'persist-stash', '2020-01-01T00:00:00Z');
    // First call: provider answers, every write fails → pair stashed.
    __setPersistExecutorForTests(async () => {
      throw new Error('database unreachable');
    });
    const callsBefore = squareOAuthCalls;
    const first = await refreshPosMerchant('square', merchantId, 'square-OLD-refresh');
    assert.equal(first, null);
    assert.equal(squareOAuthCalls, callsBefore + 1, 'first call refreshed at the provider once');
    assert.ok(getPendingPersist(merchantId, 'square'), 'pair stashed after the failed persist');
    assert.ok(getRefreshBackoff(merchantId, 'square'), 'merchant is in backoff after the failure');
    // The database recovers. The next call — even inside the backoff
    // window — must retry the WRITE from the stash, not the refresh:
    // the presented refresh token is single-use and already dead.
    __setPersistExecutorForTests(null);
    const second = await refreshPosMerchant('square', merchantId, 'square-OLD-refresh');
    assert.equal(second, 'sq-FRESH-token', 'the write-retry returns the stashed pair\u2019s access token');
    assert.equal(squareOAuthCalls, callsBefore + 1, 'the provider was NOT called again — the retry was a write, not a refresh');
    assert.equal(getPendingPersist(merchantId, 'square'), undefined, 'the landed write cleared the stash');
    assert.equal(getRefreshBackoff(merchantId, 'square'), undefined, 'the landed write cleared the backoff');
    const after = await query<{ access_token_enc: string; refresh_token_enc: string }>(
      `SELECT access_token_enc, refresh_token_enc FROM pos_credentials WHERE merchant_id = $1`,
      [merchantId],
    );
    assert.equal(decryptSecret(after.rows[0].access_token_enc), 'sq-FRESH-token');
    assert.equal(decryptSecret(after.rows[0].refresh_token_enc), 'sq-FRESH-refresh');
  });
});

// ---------------------------------------------------------------------------
describe('FPA-14 M2: Helcim getCardConfig freshness', () => {
  before(() => { installFetch(); });
  after(() => { globalThis.fetch = origFetch; });

  it('every call returns a FRESH checkout token (no shared cached session)', async () => {
    const callsBefore = helcimInitCalls;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cfg1 = await helcimAdapter.getCardConfig('loc', { privateToken: 'helcim-api-token' } as any, undefined);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const cfg2 = await helcimAdapter.getCardConfig('loc', { privateToken: 'helcim-api-token' } as any, undefined);
    assert.equal(helcimInitCalls, callsBefore + 2, 'each call initialized a new HelcimPay session');
    assert.ok(cfg1.publishableKey);
    assert.ok(cfg2.publishableKey);
    assert.notEqual(cfg1.publishableKey, cfg2.publishableKey, 'guests never share a checkoutToken');
  });
});

// ---------------------------------------------------------------------------
describe('FPA-14 M3: Shopify parseWebhookEvent composite ref', () => {
  before(() => { installFetch(); });
  after(() => { globalThis.fetch = origFetch; });

  it('emits "<shop>:<draftId>" from the X-Shopify-Shop-Domain header', async () => {
    const body = { id: 4242, status: 'open' };
    const rawBody = JSON.stringify(body);
    const hmac = createHmac('sha256', 'shopify-secret-fb2').update(rawBody, 'utf8').digest('base64');
    const events = await shopifyAdapter.parseWebhookEvent({
      headers: {
        'x-shopify-hmac-sha256': hmac,
        'x-shopify-topic': 'draft_orders/update',
        'x-shopify-shop-domain': 'testshop.myshopify.com',
        'x-shopify-webhook-id': 'wh-fb2-1',
      },
      rawBody,
      body,
      notificationUrl: 'https://example.test/api/webhooks/shopify',
    });
    assert.equal(events.length, 1);
    assert.equal(events[0].checkId, 'testshop.myshopify.com:4242');
    assert.equal(events[0].type, 'check.updated');
    assert.equal(events[0].eventId, 'wh-fb2-1');
  });

  it('drops the event when no valid shop domain is available (no unmatchable bare ref)', async () => {
    const body = { id: 4242, status: 'open' };
    const rawBody = JSON.stringify(body);
    const hmac = createHmac('sha256', 'shopify-secret-fb2').update(rawBody, 'utf8').digest('base64');
    const events = await shopifyAdapter.parseWebhookEvent({
      headers: {
        'x-shopify-hmac-sha256': hmac,
        'x-shopify-topic': 'draft_orders/update',
        'x-shopify-webhook-id': 'wh-fb2-2',
      },
      rawBody,
      body,
      notificationUrl: 'https://example.test/api/webhooks/shopify',
    });
    assert.deepEqual(events, []);
  });
});
