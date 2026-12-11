// Fix Batch 2 (worker W2) — portal auth + email + guest receipt/lockout.
//
// Proves:
//  FPA-02 M1: must_change_password is enforced server-side — the identity
//    carries the flag + temp expiry; a must-change user is 403'd off
//    non-allowed portal surfaces (check detail here), may still reach
//    /api/portal/me, change-password and logout; an EXPIRED temp password
//    cannot log in (401 temp_password_expired); a successful change
//    clears BOTH the flag and temp_password_expires_at.
//  FPA-02 M2: getPortalUser returns null for a genuine no-row token but
//    THROWS 503 on a DB error (never a session-killing 401).
//  FPA-02 M3 / FPA-05 M3: receipt emails reconcile a split payment —
//    whole-check items, then a "Your share of the check" line when the
//    items don't sum to the share, a Tip line, Total = share + tip.
//  FPA-02 M4: Resend sends share one helper — 10s AbortSignal timeout, a
//    per-send Idempotency-Key stable across exactly one retry on
//    network/5xx, and no retry on 4xx.
//  FPA-05 M2: receipt email + print timestamps render in the location's
//    timezone (America/Toronto here) with the zone labelled.
//  FPA-05 M4: failed-payment lockout is per payer IP (10 FAILED/15 min
//    locks out only that IP; successful payments never count); the whole
//    check keeps a 50/15 min sanity ceiling.
//  FPA-04 M2 (portal leg): change-password refuses demo locations.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-portal-auth.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = 'test-staff-token';
process.env.SQUARE_ACCESS_TOKEN = 'sq-test-token';
process.env.SQUARE_APPLICATION_ID = 'sq0idp-test';
process.env.SQUARE_APP_ID = 'sq0idp-test';
process.env.SQUARE_APP_SECRET = 'sq-test-secret';
process.env.RESEND_API_KEY = 're_test_key';
process.env.RECEIPT_FROM_EMAIL = 'receipts@smarttablepay.com';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { encryptSecret, hashPassword } = await import('../src/crypto.js');
const { buildApp } = await import('../src/index.js');
const { getPortalUser } = await import('../src/routes/portal.js');
const { sendReceiptEmail } = await import('../src/services/email.js');

// ---- fetch stub: Square + Resend -------------------------------------------
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function sqOrder(id: string, items: { name: string; qty: number; amount: number }[]) {
  const total = items.reduce((s, i) => s + i.amount * i.qty, 0);
  return {
    id,
    location_id: 'SQL-FB2',
    state: 'OPEN',
    line_items: items.map((i) => ({
      name: i.name,
      quantity: String(i.qty),
      total_money: { amount: i.amount * i.qty, currency: 'CAD' },
    })),
    total_money: { amount: total, currency: 'CAD' },
    net_amount_due_money: { amount: total, currency: 'CAD' },
    tenders: [],
  };
}

const ORDERS: Record<string, { name: string; qty: number; amount: number }[]> = {
  'ORD-FB2-A': [
    { name: 'Burger', qty: 1, amount: 6000 },
    { name: 'Wine', qty: 1, amount: 4000 },
  ],
  'ORD-FB2-B': [{ name: 'Feast', qty: 1, amount: 10000 }],
  'ORD-FB2-LOCK': [{ name: 'Burger', qty: 1, amount: 1200 }],
  'ORD-FB2-CEIL': [{ name: 'Burger', qty: 1, amount: 1200 }],
};

type ResendBehavior = 'ok' | '500-once' | '400' | 'throw-once';
let resendBehavior: ResendBehavior = 'ok';
let resendCalls: { headers: Record<string, string>; body: string; hasSignal: boolean }[] = [];

const origFetch = globalThis.fetch;
function installFetch() {
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url.startsWith('https://api.resend.com')) {
      resendCalls.push({
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ''),
        hasSignal: !!init?.signal,
      });
      const behavior = resendBehavior;
      if (behavior === '500-once' || behavior === 'throw-once') resendBehavior = 'ok';
      if (behavior === '500-once') return json({ error: 'provider boom' }, 500);
      if (behavior === 'throw-once') throw new Error('socket hang up');
      if (behavior === '400') return json({ error: 'bad request' }, 400);
      return json({ id: 'em-fb2' });
    }
    const u = new URL(url);
    if (u.pathname === '/v2/payments' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { source_id?: string; amount_money?: { amount: number } };
      if (body.source_id === 'cnon:decline-fb2') {
        return json({ errors: [{ code: 'CARD_DECLINED', detail: 'Card declined.' }] }, 402);
      }
      return json({
        payment: {
          id: `sqpay-${randomUUID()}`,
          status: 'COMPLETED',
          amount_money: body.amount_money ?? { amount: 0, currency: 'CAD' },
          tip_money: { amount: 0, currency: 'CAD' },
        },
      });
    }
    const payOrder = /\/v2\/orders\/([\w-]+)\/pay$/.exec(u.pathname);
    if (payOrder && method === 'POST') return json({ order: sqOrder(payOrder[1], ORDERS[payOrder[1]] ?? []) });
    const getOrder = /\/v2\/orders\/([\w-]+)$/.exec(u.pathname);
    if (getOrder && method === 'GET') return json({ order: sqOrder(getOrder[1], ORDERS[getOrder[1]] ?? []) });
    return json({ errors: [{ code: 'NOT_FOUND', detail: `unexpected: ${method} ${url}` }] }, 404);
  }) as typeof fetch;
}

// ---- seed -------------------------------------------------------------------
const MERCHANT = randomUUID();
const LOC = randomUUID();
const LOC_DEMO = randomUUID();
const TABLE_A = randomUUID();
const TABLE_LOCK = randomUUID();
const TABLE_CEIL = randomUUID();
const TOK_A = 'tok-fb2-a';
const TOK_LOCK = 'tok-fb2-lock';
const TOK_CEIL = 'tok-fb2-ceil';

async function seedCheck(tableId: string, ref: string, total: number): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO checks(id, table_id, location_id, square_order_id, external_check_ref, pos_type, merchant_id, state, total_cents, currency)
     VALUES ($1,$2,$3,$4,$4,'square',$5,'OPEN',$6,'CAD')`,
    [id, tableId, LOC, ref, MERCHANT, total],
  );
  return id;
}

async function seedPayment(checkId: string, ref: string, amount: number, tip: number, status = 'COMPLETED'): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO payments(id, check_id, amount_cents, tip_cents, status, idempotency_key, external_payment_ref, currency)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'CAD')`,
    [id, checkId, amount, tip, status, randomUUID(), ref],
  );
  return id;
}

async function seedPortalUser(email: string, password: string, locationId: string, mustChange: boolean, expiresAt: string | null) {
  const id = randomUUID();
  await query(
    `INSERT INTO portal_users(id, email, password_hash, role, location_id, must_change_password, temp_password_expires_at)
     VALUES ($1,$2,$3,'owner',$4,$5,$6)`,
    [id, email, await hashPassword(password), locationId, mustChange, expiresAt],
  );
  return id;
}

describe('FB2: portal auth + email + guest receipt/lockout', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  let mustToken = '';

  const login = (email: string, password: string) =>
    app.inject({ method: 'POST', url: '/api/portal/login', payload: { email, password } });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  before(async () => {
    installFetch();
    await migrate();
    app = await buildApp({ logger: false });

    await query(
      `INSERT INTO merchants(id, pos_type, external_merchant_ref, square_merchant_id, access_token_enc, refresh_token_enc, token_expires_at)
       VALUES ($1,'square','sqm-fb2','sqm-fb2',$2,$3,'2099-06-01T00:00:00Z')`,
      [MERCHANT, encryptSecret('sq-token'), encryptSecret('sq-refresh')],
    );
    await query(
      `INSERT INTO pos_credentials(id, merchant_id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc, token_expires_at)
       VALUES ($1,$2,'square','sqm-fb2',$3,$4,'2099-06-01T00:00:00Z')`,
      [randomUUID(), MERCHANT, encryptSecret('sq-token'), encryptSecret('sq-refresh')],
    );
    await query(
      `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency, demo, timezone)
       VALUES ($1,$2,'square','SQL-FB2','SQL-FB2','FB2 House','CAD',false,'America/Toronto')`,
      [LOC, MERCHANT],
    );
    await query(
      `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency, demo)
       VALUES ($1,$2,'square','SQL-FB2-D','SQL-FB2-D','FB2 Demo','CAD',true)`,
      [LOC_DEMO, MERCHANT],
    );
    for (const [id, name, token] of [
      [TABLE_A, 'T-A', TOK_A],
      [TABLE_LOCK, 'T-LOCK', TOK_LOCK],
      [TABLE_CEIL, 'T-CEIL', TOK_CEIL],
    ] as const) {
      await query(`INSERT INTO tables(id, location_id, name, qr_token, state) VALUES ($1,$2,$3,$4,'SEATED')`, [id, LOC, name, token]);
    }
    const chkA = await seedCheck(TABLE_A, 'ORD-FB2-A', 10000);
    const chkB = await seedCheck(TABLE_A, 'ORD-FB2-B', 10000);
    await seedCheck(TABLE_LOCK, 'ORD-FB2-LOCK', 1200);
    const chkCeil = await seedCheck(TABLE_CEIL, 'ORD-FB2-CEIL', 1200);
    await seedPayment(chkA, 'pay-fb2-a', 3000, 500);
    await seedPayment(chkB, 'pay-fb2-b', 10000, 0);
    await seedPayment(chkA, 'pay-fb2-print', 3000, 500);
    for (let i = 0; i < 50; i++) await seedPayment(chkCeil, `fail-fb2-${i}`, 100, 0, 'FAILED');
    await query(
      `INSERT INTO devices(id, location_id, table_id, token_hash) VALUES ($1,$2,$3,'hash-fb2')`,
      [randomUUID(), LOC, TABLE_A],
    );

    const in2h = new Date(Date.now() + 2 * 3600_000).toISOString();
    const ago1h = new Date(Date.now() - 3600_000).toISOString();
    await seedPortalUser('must@fb2.test', 'Temp-pass-123', LOC, true, in2h);
    await seedPortalUser('expired@fb2.test', 'Temp-pass-456', LOC, true, ago1h);
    await seedPortalUser('demo@fb2.test', 'Temp-pass-789', LOC_DEMO, true, in2h);
    await seedPortalUser('plain@fb2.test', 'Plain-pass-123', LOC, false, null);
  });

  after(async () => {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = origFetch;
    if (app) await app.close();
  });

  it('FPA-02 M1: login with a live temp password works and flags must_change_password', async () => {
    const res = await login('must@fb2.test', 'Temp-pass-123');
    assert.equal(res.statusCode, 200, res.payload);
    const body = JSON.parse(res.payload);
    assert.equal(body.user.must_change_password, true);
    mustToken = body.token as string;
    assert.ok(mustToken);
  });

  it('FPA-02 M1: the identity carries the flag + expiry, and /api/portal/me stays reachable', async () => {
    const identity = await getPortalUser(mustToken);
    assert.ok(identity);
    assert.equal(identity.must_change_password, true);
    assert.equal(typeof identity.temp_password_expires_at, 'string');
    const res = await app.inject({ method: 'GET', url: '/api/portal/me', headers: bearer(mustToken) });
    assert.equal(res.statusCode, 200, res.payload);
    assert.equal(JSON.parse(res.payload).user.must_change_password, true);
  });

  it('FPA-02 M1: a must-change user is 403 password_change_required off the allowed endpoints', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/checks/ORD-FB2-A', headers: bearer(mustToken) });
    assert.equal(res.statusCode, 403, res.payload);
    assert.equal(JSON.parse(res.payload).error, 'password_change_required');
  });

  it('FPA-02 M1: an expired temp password cannot log in (401 temp_password_expired)', async () => {
    const res = await login('expired@fb2.test', 'Temp-pass-456');
    assert.equal(res.statusCode, 401, res.payload);
    assert.equal(JSON.parse(res.payload).error, 'temp_password_expired');
  });

  it('FPA-04 M2: change-password refuses a demo location', async () => {
    const demoLogin = await login('demo@fb2.test', 'Temp-pass-789');
    assert.equal(demoLogin.statusCode, 200, demoLogin.payload);
    const demoToken = JSON.parse(demoLogin.payload).token as string;
    const res = await app.inject({
      method: 'POST', url: '/api/portal/change-password', headers: bearer(demoToken),
      payload: { current_password: 'Temp-pass-789', new_password: 'Demo-new-pass-1' },
    });
    assert.equal(res.statusCode, 403, res.payload);
    assert.equal(JSON.parse(res.payload).code, 'demo_location');
  });

  it('FPA-02 M1: a successful change clears the flag AND the temp expiry', async () => {
    const wrong = await app.inject({
      method: 'POST', url: '/api/portal/change-password', headers: bearer(mustToken),
      payload: { current_password: 'not-the-password', new_password: 'NewPass-12345' },
    });
    assert.equal(wrong.statusCode, 401, wrong.payload);
    const changed = await app.inject({
      method: 'POST', url: '/api/portal/change-password', headers: bearer(mustToken),
      payload: { current_password: 'Temp-pass-123', new_password: 'NewPass-12345' },
    });
    assert.equal(changed.statusCode, 200, changed.payload);
    const row = await query<{ must_change_password: boolean; temp_password_expires_at: unknown }>(
      `SELECT must_change_password, temp_password_expires_at FROM portal_users WHERE email = 'must@fb2.test'`,
    );
    assert.equal(row.rows[0].must_change_password, false);
    assert.equal(row.rows[0].temp_password_expires_at, null);
    // The same token now reaches the previously blocked surface.
    const detail = await app.inject({ method: 'GET', url: '/api/checks/ORD-FB2-A', headers: bearer(mustToken) });
    assert.equal(detail.statusCode, 200, detail.payload);
    assert.equal(JSON.parse(detail.payload).total_cents, 10000);
  });

  it('FPA-02 M2: an unknown token resolves to null (the genuine 401 path)', async () => {
    assert.equal(await getPortalUser('no-such-token'), null);
    assert.equal(await getPortalUser(''), null);
  });

  it('FPA-02 M3 + FPA-05 M2: a split-payment receipt email shows share, tip, share+tip total, location zone', async () => {
    resendCalls = [];
    resendBehavior = 'ok';
    const res = await app.inject({
      method: 'POST', url: `/api/t/${TOK_A}/receipt-email`,
      payload: { email: 'guest@example.com', payment_id: 'pay-fb2-a' },
    });
    assert.equal(res.statusCode, 200, res.payload);
    assert.equal(JSON.parse(res.payload).sent, true);
    assert.equal(resendCalls.length, 1);
    const html = JSON.parse(resendCalls[0].body).html as string;
    assert.ok(html.includes('Burger') && html.includes('Wine'), 'whole-check items still listed');
    assert.ok(html.includes('Your share of the check'), 'share line present when items do not sum to the share');
    assert.ok(html.includes('$30.00'), 'share amount ($30.00 of the $100 check)');
    assert.ok(html.includes('Tip') && html.includes('$5.00'), 'tip line present');
    assert.ok(html.includes('$35.00'), 'total = share + tip');
    assert.match(html, /E[SD]T/, 'timestamp labelled with the location zone (America/Toronto)');
  });

  it('FPA-02 M3: a full-share receipt email has no share line and totals the share', async () => {
    resendCalls = [];
    const res = await app.inject({
      method: 'POST', url: `/api/t/${TOK_A}/receipt-email`,
      payload: { email: 'guest@example.com', payment_id: 'pay-fb2-b' },
    });
    assert.equal(res.statusCode, 200, res.payload);
    const html = JSON.parse(resendCalls[0].body).html as string;
    assert.ok(!html.includes('Your share of the check'), 'items sum to the share — no share line');
    assert.ok(html.includes('$100.00'), 'total is the full share');
  });

  it('FPA-02 M4: one retry on 5xx with a stable Idempotency-Key; no retry on 4xx', async () => {
    const receipt = {
      restaurantName: 'FB2 House', tableName: 'T-A',
      items: [{ name: 'Burger', quantity: 1, amountCents: 1200 }],
      totalCents: 1200, currency: 'CAD', paidAt: '2026-12-09, 07:13 p.m. EST',
    };
    resendCalls = [];
    resendBehavior = '500-once';
    const sent = await sendReceiptEmail('guest@example.com', receipt);
    assert.equal(sent.sent, true);
    assert.equal(resendCalls.length, 2, 'exactly one retry on 5xx');
    const key1 = resendCalls[0].headers['Idempotency-Key'];
    assert.ok(key1, 'Idempotency-Key header present');
    assert.equal(resendCalls[1].headers['Idempotency-Key'], key1, 'same key across the retry');
    assert.ok(resendCalls[0].hasSignal, 'AbortSignal timeout passed to fetch');

    resendCalls = [];
    resendBehavior = 'throw-once';
    const sent2 = await sendReceiptEmail('guest@example.com', receipt);
    assert.equal(sent2.sent, true);
    assert.equal(resendCalls.length, 2, 'exactly one retry on a network error');
    assert.notEqual(resendCalls[0].headers['Idempotency-Key'], key1, 'a new logical send gets a fresh key');

    resendCalls = [];
    resendBehavior = '400';
    await assert.rejects(() => sendReceiptEmail('guest@example.com', receipt), /Resend API 400/);
    assert.equal(resendCalls.length, 1, 'no retry on 4xx');
    resendBehavior = 'ok';
  });

  it('FPA-05 M2: the printed receipt timestamp carries the location zone label', async () => {
    const res = await app.inject({
      method: 'POST', url: `/api/t/${TOK_A}/receipt-print`,
      payload: { payment_id: 'pay-fb2-print' },
    });
    assert.equal(res.statusCode, 200, res.payload);
    assert.equal(JSON.parse(res.payload).printed, true);
    const jobs = await query<{ lines: string }>(`SELECT lines FROM print_jobs WHERE table_id = $1`, [TABLE_A]);
    assert.equal(jobs.rows.length, 1);
    const text = (JSON.parse(jobs.rows[0].lines) as string[]).join('\n');
    assert.match(text, /E[SD]T/, 'paid-at line labelled with the location zone (America/Toronto)');
  });

  it('FPA-05 M4: 10 failures lock out only the offending IP; successes never count', async () => {
    const pay = (ip: string, nonce: string, mode: string, amountCents?: number) =>
      app.inject({
        method: 'POST',
        url: `/api/checks/ORD-FB2-LOCK/pay?table_token=${TOK_LOCK}`,
        remoteAddress: ip,
        payload: {
          card_nonce: nonce,
          idempotency_key: randomUUID(),
          mode,
          ...(amountCents !== undefined ? { amount_cents: amountCents } : {}),
          tip_cents: 0,
        },
      });
    const ipA = '198.51.100.7';
    // A successful (partial) payment from IP A must NOT count as a failure.
    const ok = await pay(ipA, 'cnon:ok-fb2', 'custom', 100);
    assert.equal(ok.statusCode, 200, ok.payload);
    for (let i = 0; i < 9; i++) {
      const res = await pay(ipA, 'cnon:decline-fb2', 'full');
      assert.equal(res.statusCode, 402, `decline ${i + 1}: ${res.payload}`);
    }
    // 9 counted failures: the 10th attempt still reaches the POS…
    const tenth = await pay(ipA, 'cnon:decline-fb2', 'full');
    assert.equal(tenth.statusCode, 402, tenth.payload);
    // …and now IP A is locked out.
    const locked = await pay(ipA, 'cnon:decline-fb2', 'full');
    assert.equal(locked.statusCode, 429, locked.payload);
    // Another guest (another IP) at the same table can still pay.
    const other = await pay('203.0.113.9', 'cnon:decline-fb2', 'full');
    assert.equal(other.statusCode, 402, other.payload);
  });

  it('FPA-05 M4: the whole-check sanity ceiling (50 FAILED / 15 min) still applies to any IP', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/checks/ORD-FB2-CEIL/pay?table_token=${TOK_CEIL}`,
      remoteAddress: '192.0.2.55',
      payload: { card_nonce: 'cnon:ok-fb2', idempotency_key: randomUUID(), mode: 'full', tip_cents: 0 },
    });
    assert.equal(res.statusCode, 429, res.payload);
  });

  // LAST on purpose: it breaks the portal_tokens table for everything after.
  it('FPA-02 M2: a DB error in getPortalUser throws 503, never a silent null', async () => {
    await query(`DROP TABLE portal_tokens`);
    await assert.rejects(
      () => getPortalUser('any-token'),
      (e: unknown) => (e as { statusCode?: number }).statusCode === 503,
    );
  });
});
