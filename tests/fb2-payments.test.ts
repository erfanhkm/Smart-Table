// Fix Batch 2 — payments / refunds / reconcile (W6) regression tests.
//
//   FPA-10 M1  PayOrder lists (resume path + Square cash close-out)
//              include stranded PENDING rows carrying a POS tender ref.
//   FPA-10 M2  a settle failure after the charge landed RETURNS the
//              payment id (needsReconciliation) instead of throwing
//              409; the same-key retry never re-charges.
//   FPA-10 M3  durable writes use a dedicated pool (FB2-C M5: proven
//              behaviourally via pool-factory injection, not a pin).
//   FB2-C      M3 PayOrder lists union in POS-native tenders (no
//              payments row) in all three close-out paths; M4 manual-
//              review persistence is idempotent; M3b replay precedes
//              amount/remaining validation; L4 the reconcile failed-
//              PayOrder branch and the FPA-10 M2 CARD branch.
//   FPA-11 M1  refund amount_cents present-but-invalid is a 400 at the
//              route AND the service; absent still defaults to the
//              full refundable remainder.
//   FPA-11 M2  reconcile persists manual-review outcomes (audit_log +
//              checks.reconcile_review) and runs PayOrder itself for a
//              reconcile-closed Square check.
//   FPA-11 M3  reconcile never re-attaches a PENDING row's tender ref
//              to another row; migration 037's plain unique index
//              (NULLs distinct, so ref-less rows never conflict)
//              backs that at the DB level.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-payments.test.ts
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = ['test', 'token', '123'].join('-');
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { encryptSecret } = await import('../src/crypto.js');
const { payCheck, __setDurablePoolForTests } = await import('../src/services/payments.js');
const { refundPayment } = await import('../src/services/refunds.js');
const { reconcilePendingPayments } = await import('../src/services/reconcile.js');
const { buildApp } = await import('../src/index.js');

const paymentsSrc = await readFile(new URL('../src/services/payments.ts', import.meta.url), 'utf8');
const migration037 = await readFile(new URL('../migrations/037_reconcile_tender_ref.sql', import.meta.url), 'utf8');

// ---- Square fetch mock -----------------------------------------------------
interface Tender { id: string; amount: number; tip: number }
const orders = new Map<string, { total: number; tenders: Tender[] }>();
const paymentObjects = new Map<string, { amount: number; tip: number; source: string }>();
const payOrderCalls: { orderId: string; paymentIds: string[] }[] = [];
let createPaymentCalls = 0;
let payOrderAttempts = 0;
let payOrderFailures = 0; // next N PayOrder calls answer 500
let refundCalls = 0;
let paySeq = 0;
let refundSeq = 0;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
function orderObj(id: string) {
  const o = orders.get(id);
  if (!o) return null;
  return {
    id, location_id: 'SQLoc1', state: 'OPEN',
    total_money: { amount: o.total, currency: 'CAD' },
    line_items: [{ name: 'Item', quantity: '1', total_money: { amount: o.total, currency: 'CAD' } }],
    tenders: o.tenders.map((t) => ({
      id: t.id, payment_id: t.id, type: 'CARD',
      amount_money: { amount: t.amount, currency: 'CAD' },
      tip_money: { amount: t.tip, currency: 'CAD' },
    })),
  };
}
function installFetch() {
  const orig = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(init.body as string) : {};
    if (url.includes('/v2/refunds')) {
      refundCalls += 1;
      refundSeq += 1;
      return json({ refund: { id: `FB2REF${refundSeq}`, status: 'COMPLETED' } });
    }
    const payOrderM = /\/v2\/orders\/([A-Za-z0-9-]+)\/pay$/.exec(url);
    if (payOrderM && method === 'POST') {
      payOrderAttempts += 1;
      if (payOrderFailures > 0) {
        payOrderFailures -= 1;
        return json({ errors: [{ code: 'INTERNAL_SERVER_ERROR', detail: 'boom' }] }, 500);
      }
      payOrderCalls.push({ orderId: payOrderM[1], paymentIds: (body.payment_ids ?? []) as string[] });
      return json({ order: orderObj(payOrderM[1]) });
    }
    const orderM = /\/v2\/orders\/([A-Za-z0-9-]+)$/.exec(url);
    if (orderM && method === 'GET') {
      const o = orderObj(orderM[1]);
      return o ? json({ order: o }) : json({ errors: [{ code: 'NOT_FOUND', detail: 'no order' }] }, 404);
    }
    const payGetM = /\/v2\/payments\/([A-Za-z0-9-]+)$/.exec(url);
    if (payGetM && method === 'GET') {
      const p = paymentObjects.get(payGetM[1]);
      if (!p) return json({ errors: [{ code: 'NOT_FOUND', detail: 'no payment' }] }, 404);
      return json({
        payment: {
          id: payGetM[1], source_type: p.source, status: 'COMPLETED', order_id: 'FB2-ANY',
          amount_money: { amount: p.amount, currency: 'CAD' },
          tip_money: { amount: p.tip, currency: 'CAD' },
        },
      });
    }
    if (url.includes('/v2/payments') && method === 'POST') {
      createPaymentCalls += 1;
      paySeq += 1;
      const pid = `FB2PAY${paySeq}`;
      const amt = (body.amount_money?.amount ?? 0) as number;
      const tip = (body.tip_money?.amount ?? 0) as number;
      paymentObjects.set(pid, { amount: amt, tip, source: body.source_id === 'EXTERNAL' ? 'EXTERNAL' : 'CARD' });
      const o = orders.get(body.order_id as string);
      if (o) o.tenders.push({ id: pid, amount: amt + tip, tip }); // tender amount INCLUDES tip
      return json({ payment: { id: pid } });
    }
    return json({ errors: [{ code: 'NOT_FOUND', detail: 'unexpected in test' }] }, 404);
  }) as typeof fetch;
  return () => { globalThis.fetch = orig; };
}

// ---- seed ------------------------------------------------------------------
const MERCHANT = 'm-fb2';
const LOC = 'loc-fb2';
const checkIds: Record<string, string> = {};
async function seedCheck(orderId: string, total: number) {
  const tId = randomUUID();
  checkIds[orderId] = randomUUID();
  orders.set(orderId, { total, tenders: [] });
  await query(`INSERT INTO tables(id, location_id, name, qr_token, state) VALUES ($1,$2,$3,$4,'SEATED')`,
    [tId, LOC, `T-${orderId}`, randomUUID().replace(/-/g, '')]);
  await query(`INSERT INTO checks(id, table_id, pos_type, external_check_ref, square_order_id, merchant_id, state, total_cents, currency)
    VALUES ($1,$2,'square',$3,$3,$4,'OPEN',$5,'CAD')`,
    [checkIds[orderId], tId, orderId, MERCHANT, total]);
}
async function seedPending(checkId: string, opts: {
  ref?: string; amount: number; tip?: number; mode?: string; key?: string; ageHours: number;
}): Promise<string> {
  const id = randomUUID();
  const created = new Date(Date.now() - opts.ageHours * 3_600_000).toISOString();
  await query(
    `INSERT INTO payments(id, check_id, amount_cents, tip_cents, split_mode, status, idempotency_key, pos_tender_ref, created_at)
     VALUES ($1,$2,$3,$4,$5,'PENDING',$6,$7,$8)`,
    [id, checkId, opts.amount, opts.tip ?? 0, opts.mode ?? 'custom', opts.key ?? randomUUID(), opts.ref ?? null, created],
  );
  return id;
}
async function seed() {
  await migrate();
  await query(`INSERT INTO merchants(id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
    VALUES ($1,'square','sq-merchant',$2,$3)`, [MERCHANT, encryptSecret('x'), encryptSecret('x')]);
  await query(`INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency)
    VALUES ($1,$2,'square','SQLoc1','SQLoc1','FB2 House','CAD')`, [LOC, MERCHANT]);
  await query(`INSERT INTO pos_credentials(id, merchant_id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
    VALUES ($1,$2,'square','sq-merchant',$3,$4)`, [randomUUID(), MERCHANT, encryptSecret('SQ-TOKEN'), encryptSecret('x')]);
}

describe('Fix Batch 2 — payments/refunds/reconcile', () => {
  before(async () => {
    installFetch();
    await seed();
  });

  it('FPA-10 M3 / FB2-C M5: durable writes route through the injected durable pool (behavioural, pool-factory injection)', async () => {
    // FB2-C M5: the old proof was a source-text pin (the D1 disease) —
    // it asserted file text, and under pg-mem the durable pool never
    // even executed. payments.ts now exposes a pool-injection seam:
    // install a RECORDING pool that delegates to the real (pg-mem) DB,
    // run a real payment, and prove the charge-started marker and the
    // tender-ref persist both went THROUGH the injected pool.
    const seen: string[] = [];
    const recordingPool = {
      query: async (text: string, params?: unknown[]) => {
        seen.push(text);
        const r = await query(text, params);
        return { rows: r.rows, rowCount: r.rowCount };
      },
    };
    __setDurablePoolForTests(recordingPool as never);
    try {
      await seedCheck('FB2DP', 4000);
      const res = await payCheck({
        checkRef: 'FB2DP', checkId: checkIds.FB2DP, mode: 'full', tipCents: 0,
        idempotencyKey: randomUUID(), source: { kind: 'external', label: 'CASH' },
      });
      assert.equal(res.checkState, 'COMPLETED');
    } finally {
      __setDurablePoolForTests(null);
    }
    assert.ok(
      seen.some((s) => s.includes('charge_started_at')),
      `the charge-started marker went through the durable pool (saw ${seen.length} durable writes)`,
    );
    assert.ok(
      seen.some((s) => s.includes('pos_tender_ref')),
      'the tender-ref persist went through the durable pool',
    );
    // The production default is untouched by the seam: the dedicated
    // pool is still capped at 2 (a config fact, asserted on the source
    // because no behavioural probe can observe a pool cap under pg-mem).
    assert.ok(paymentsSrc.includes('max: 2'), 'dedicated durable pool is capped at 2');
  });

  it('FPA-10 M1: the Square cash close-out PayOrder list includes a stranded PENDING tender ref', async () => {
    await seedCheck('FB2M1', 10000);
    // A stranded PENDING row whose tender DOES exist at Square.
    orders.get('FB2M1')!.tenders.push({ id: 'T-STRAND', amount: 4000, tip: 0 });
    await seedPending(checkIds.FB2M1, { ref: 'T-STRAND', amount: 4000, ageHours: 0.05 });
    const before = payOrderCalls.length;
    const res = await payCheck({
      checkRef: 'FB2M1', checkId: checkIds.FB2M1, mode: 'full', tipCents: 0,
      idempotencyKey: randomUUID(), source: { kind: 'external', label: 'CASH' },
    });
    assert.equal(res.checkState, 'COMPLETED');
    const call = payOrderCalls.slice(before).find((c) => c.orderId === 'FB2M1');
    assert.ok(call, 'PayOrder ran for the cash close-out');
    assert.ok(call!.paymentIds.includes('T-STRAND'),
      `PayOrder list must include the stranded PENDING tender (got ${call!.paymentIds.join(',')})`);
    assert.ok(call!.paymentIds.includes(res.paymentId), 'and the new cash payment');
  });

  it('FPA-10 M1: the resume-path PayOrder list includes another PENDING row\'s tender ref, without re-charging', async () => {
    await seedCheck('FB2R', 10000);
    orders.get('FB2R')!.tenders.push({ id: 'T-MINE', amount: 6000, tip: 0 }, { id: 'T-OTHER', amount: 4000, tip: 0 });
    const keyA = randomUUID();
    await seedPending(checkIds.FB2R, { ref: 'T-MINE', amount: 6000, key: keyA, ageHours: 0.05 });
    await seedPending(checkIds.FB2R, { ref: 'T-OTHER', amount: 4000, ageHours: 0.05 });
    const chargesBefore = createPaymentCalls;
    const payBefore = payOrderCalls.length;
    const res = await payCheck({
      checkRef: 'FB2R', checkId: checkIds.FB2R, mode: 'custom', amountCents: 6000, tipCents: 0,
      idempotencyKey: keyA, source: { kind: 'card', nonce: 'cnon:card-nonce-ok' },
    });
    assert.equal(res.paymentId, 'T-MINE', 'the stranded charge resolves, it is not re-charged');
    assert.equal(createPaymentCalls, chargesBefore, 'no new charge was created');
    const call = payOrderCalls.slice(payBefore).find((c) => c.orderId === 'FB2R');
    assert.ok(call, 'resume close-out ran PayOrder');
    assert.ok(call!.paymentIds.includes('T-MINE') && call!.paymentIds.includes('T-OTHER'),
      `PayOrder list must carry both tenders (got ${call!.paymentIds.join(',')})`);
  });

  it('FPA-10 M2: a settle failure after the charge landed returns the payment id; same-key retry never re-charges', async () => {
    await seedCheck('FB2S', 6000);
    const key = randomUUID();
    payOrderFailures = 1; // the close-out PayOrder blows up AFTER the charge lands
    const chargesBefore = createPaymentCalls;
    const res = await payCheck({
      checkRef: 'FB2S', checkId: checkIds.FB2S, mode: 'full', tipCents: 0,
      idempotencyKey: key, source: { kind: 'external', label: 'CASH' },
    });
    assert.equal(createPaymentCalls, chargesBefore + 1, 'exactly one charge was created');
    assert.ok(res.paymentId.startsWith('FB2PAY'), `the landed payment id is returned, not a 409 (got ${res.paymentId})`);
    assert.equal(res.needsReconciliation, true, 'the caller is told the settle needs reconciliation');
    const row = await query<{ status: string; pos_tender_ref: string }>(
      `SELECT status, pos_tender_ref FROM payments WHERE idempotency_key = $1`, [key]);
    // On real Postgres the rolled-back settle UPDATE leaves the row
    // PENDING; pg-mem's pg adapter does not roll DML back, so the
    // settle UPDATE leaks as AUTHORIZED there. The engine-independent
    // invariants: never FAILED, and the tender ref is persisted so the
    // row is reconcilable either way.
    assert.notEqual(row.rows[0].status, 'FAILED', 'a landed charge is never marked FAILED');
    assert.equal(row.rows[0].pos_tender_ref, res.paymentId, 'with its tender ref persisted');

    // Same-key retry: resumes from the persisted ref, Square is never charged twice.
    const retry = await payCheck({
      checkRef: 'FB2S', checkId: checkIds.FB2S, mode: 'full', tipCents: 0,
      idempotencyKey: key, source: { kind: 'external', label: 'CASH' },
    });
    assert.equal(retry.paymentId, res.paymentId, 'retry returns the same payment');
    assert.equal(createPaymentCalls, chargesBefore + 1, 'the retry did NOT charge again');
    const after = await query<{ status: string }>(`SELECT status FROM payments WHERE idempotency_key = $1`, [key]);
    assert.ok(['AUTHORIZED', 'COMPLETED'].includes(after.rows[0].status),
      `the retry settles the row (got ${after.rows[0].status}; pg-mem replays the leaked AUTHORIZED settle, real Postgres completes it)`);
  });

  it('FPA-11 M1: refund amount present-but-invalid is rejected by the service; absent defaults to the remainder', async () => {
    await seedCheck('FB2F', 5000);
    const payRowId = randomUUID();
    paymentObjects.set('FB2PAYREF', { amount: 5000, tip: 0, source: 'CARD' });
    await query(
      `INSERT INTO payments(id, check_id, amount_cents, tip_cents, status, idempotency_key, external_payment_ref, currency)
       VALUES ($1,$2,5000,0,'COMPLETED',$3,'FB2PAYREF','CAD')`,
      [payRowId, checkIds.FB2F, randomUUID()],
    );
    for (const bad of [null, -5, 0, 2.5, Number.NaN, '5000'] as unknown[]) {
      await assert.rejects(
        () => refundPayment({ paymentRowId: payRowId, amountCents: bad as number, idempotencyKey: randomUUID() }),
        /amount_cents must be a positive integer/,
        `amount_cents=${String(bad)} must be a 400, never a silent full refund`,
      );
    }
    assert.equal(refundCalls, 0, 'no invalid attempt reached the POS');
    const res = await refundPayment({ paymentRowId: payRowId, idempotencyKey: randomUUID() });
    assert.equal(res.amount_cents, 5000, 'genuinely absent amount still defaults to the full remainder');
    assert.equal(refundCalls, 1);
  });

  it('FPA-11 M1: the refund route answers 400 for a present-but-invalid amount_cents', async () => {
    const payRowId = (await query<{ id: string }>(
      `SELECT id FROM payments WHERE check_id = $1 AND status = 'COMPLETED'`, [checkIds.FB2F])).rows[0].id;
    const app = await buildApp({ logger: false });
    try {
      for (const bad of ['5000', null, -100, 10.5]) {
        const r = await app.inject({
          method: 'POST',
          url: `/api/portal/payments/${payRowId}/refund`,
          headers: { authorization: 'Bearer test-token-123' },
          payload: { idempotency_key: randomUUID(), amount_cents: bad },
        });
        assert.equal(r.statusCode, 400, `amount_cents=${JSON.stringify(bad)} must be a 400 (got ${r.statusCode})`);
      }
    } finally {
      await app.close();
    }
  });

  it('FPA-11 M3: migration 037 adds reconcile_review + the plain unique index on pos_tender_ref', async () => {
    assert.ok(migration037.includes('ALTER TABLE checks ADD COLUMN IF NOT EXISTS reconcile_review TEXT'));
    // Pin the CREATE UNIQUE INDEX statement itself — not the migration's
    // explanatory comments: migration 037 deliberately ships a PLAIN
    // unique index (no WHERE clause). Postgres unique indexes treat
    // NULLs as distinct, so ref-less rows never conflict while non-null
    // refs are unique.
    const stmtMatch = migration037.match(/CREATE UNIQUE INDEX[^;]*;/);
    assert.ok(stmtMatch, 'migration 037 contains a CREATE UNIQUE INDEX statement');
    const stmt = stmtMatch[0];
    assert.ok(stmt.includes('uq_payments_pos_tender_ref'), 'the statement creates uq_payments_pos_tender_ref');
    assert.ok(stmt.includes('ON payments(pos_tender_ref)'), 'the statement indexes payments(pos_tender_ref)');
    assert.ok(!/\bWHERE\b/.test(stmt), 'the index is plain (no WHERE clause — not partial)');
    // Behavioural: the column exists and a duplicate tender ref is refused.
    const chk = await query<{ reconcile_review: string | null }>(
      `SELECT reconcile_review FROM checks WHERE id = $1`, [checkIds.FB2F]);
    assert.equal(chk.rows[0].reconcile_review, null);
    await seedCheck('FB2U', 1000);
    await seedPending(checkIds.FB2U, { ref: 'T-DUP', amount: 100, ageHours: 0.05 });
    await assert.rejects(
      () => seedPending(checkIds.FB2U, { ref: 'T-DUP', amount: 100, ageHours: 0.05 }),
      /unique|duplicate/i,
      'a second row carrying the same tender ref violates the plain unique index',
    );
  });

  it('FPA-11 M3: reconcile never re-attaches a PENDING row\'s tender ref to another row', async () => {
    await seedCheck('FB2C', 5000);
    orders.get('FB2C')!.tenders.push({ id: 'TQ', amount: 5000, tip: 0 });
    // P is older, amount-only evidence pointing at Q's tender.
    const pId = await seedPending(checkIds.FB2C, { amount: 5000, ageHours: 1.2 });
    const qId = await seedPending(checkIds.FB2C, { ref: 'TQ', amount: 5000, ageHours: 1.1 });
    await reconcilePendingPayments();
    const p = await query<{ status: string; external_payment_ref: string | null }>(
      `SELECT status, external_payment_ref FROM payments WHERE id = $1`, [pId]);
    assert.equal(p.rows[0].status, 'PENDING', 'P must not settle on another row\'s tender');
    assert.equal(p.rows[0].external_payment_ref, null, 'P never claimed TQ');
    const q = await query<{ status: string }>(`SELECT status FROM payments WHERE id = $1`, [qId]);
    assert.equal(q.rows[0].status, 'COMPLETED', 'Q settles on its own exact ref');
  });

  it('FPA-11 M2: reconcile runs PayOrder for a reconcile-closed Square check and leaves no review marker', async () => {
    await seedCheck('FB2PO', 5000);
    orders.get('FB2PO')!.tenders.push({ id: 'TPO', amount: 5000, tip: 0 });
    const rowId = await seedPending(checkIds.FB2PO, { ref: 'TPO', amount: 5000, ageHours: 1 });
    const payBefore = payOrderCalls.length;
    await reconcilePendingPayments();
    const row = await query<{ status: string }>(`SELECT status FROM payments WHERE id = $1`, [rowId]);
    assert.equal(row.rows[0].status, 'COMPLETED');
    const call = payOrderCalls.slice(payBefore).find((c) => c.orderId === 'FB2PO');
    assert.ok(call, 'reconcile itself invoked PayOrder to settle the Square check');
    assert.ok(call!.paymentIds.includes('TPO'), 'PayOrder carried the matched tender');
    const chk = await query<{ state: string; reconcile_review: string | null }>(
      `SELECT state, reconcile_review FROM checks WHERE id = $1`, [checkIds.FB2PO]);
    assert.equal(chk.rows[0].state, 'COMPLETED');
    assert.equal(chk.rows[0].reconcile_review, null, 'a clean PayOrder leaves no manual-review marker');
  });

  it('FPA-11 M2: a manual-review outcome is persisted (checks.reconcile_review + audit_log), not just logged', async () => {
    await seedCheck('FB2MR', 5000);
    // Stored tender ref that the POS no longer lists, aged past 24h.
    const rowId = await seedPending(checkIds.FB2MR, { ref: 'T-GONE', amount: 5000, ageHours: 25 });
    await reconcilePendingPayments();
    const row = await query<{ status: string }>(`SELECT status FROM payments WHERE id = $1`, [rowId]);
    assert.equal(row.rows[0].status, 'PENDING', 'contradictory evidence is never auto-resolved');
    const chk = await query<{ reconcile_review: string | null }>(
      `SELECT reconcile_review FROM checks WHERE id = $1`, [checkIds.FB2MR]);
    assert.ok(chk.rows[0].reconcile_review?.includes('MANUAL REVIEW'),
      `the durable marker is set (got ${JSON.stringify(chk.rows[0].reconcile_review)})`);
    const audit = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'reconcile_manual_review' AND target = $1`,
      [checkIds.FB2MR]);
    assert.ok((audit.rows[0]?.n ?? 0) >= 1, 'an audit_log row records the manual-review outcome');
  });

  it('FB2-C M3: the cash close-out PayOrder list includes a POS-native tender that has NO payments row', async () => {
    await seedCheck('FB2N1', 10000);
    // A waiter tendered $40 directly in Square: the tender exists on the
    // order, but there is NO row for it in our payments table.
    orders.get('FB2N1')!.tenders.push({ id: 'T-POSNATIVE', amount: 4000, tip: 0 });
    const before = payOrderCalls.length;
    const res = await payCheck({
      checkRef: 'FB2N1', checkId: checkIds.FB2N1, mode: 'full', tipCents: 0,
      idempotencyKey: randomUUID(), source: { kind: 'external', label: 'CASH' },
    });
    assert.equal(res.checkState, 'COMPLETED');
    const call = payOrderCalls.slice(before).find((c) => c.orderId === 'FB2N1');
    assert.ok(call, 'PayOrder ran for the cash close-out');
    assert.ok(call!.paymentIds.includes('T-POSNATIVE'),
      `PayOrder list must union in the order's own tenders (got ${call!.paymentIds.join(',')})`);
    assert.ok(call!.paymentIds.includes(res.paymentId), 'and the new cash payment');
  });

  it('FB2-C M3: the resume-path PayOrder list includes a POS-native tender that has NO payments row', async () => {
    await seedCheck('FB2N2', 10000);
    orders.get('FB2N2')!.tenders.push(
      { id: 'T-MINE2', amount: 6000, tip: 0 },
      { id: 'T-POSNATIVE2', amount: 4000, tip: 0 },
    );
    const keyA = randomUUID();
    await seedPending(checkIds.FB2N2, { ref: 'T-MINE2', amount: 6000, key: keyA, ageHours: 0.05 });
    const payBefore = payOrderCalls.length;
    const res = await payCheck({
      checkRef: 'FB2N2', checkId: checkIds.FB2N2, mode: 'custom', amountCents: 6000, tipCents: 0,
      idempotencyKey: keyA, source: { kind: 'card', nonce: 'cnon:card-nonce-ok' },
    });
    assert.equal(res.paymentId, 'T-MINE2');
    const call = payOrderCalls.slice(payBefore).find((c) => c.orderId === 'FB2N2');
    assert.ok(call, 'resume close-out ran PayOrder');
    assert.ok(call!.paymentIds.includes('T-POSNATIVE2'),
      `resume PayOrder list must union in the order's own tenders (got ${call!.paymentIds.join(',')})`);
  });

  it('FB2-C M3: reconcile\'s PayOrder list includes a POS-native tender that has NO payments row', async () => {
    await seedCheck('FB2N3', 5000);
    orders.get('FB2N3')!.tenders.push(
      { id: 'TPO2', amount: 3000, tip: 0 },
      { id: 'T-POSNATIVE3', amount: 2000, tip: 0 },
    );
    await seedPending(checkIds.FB2N3, { ref: 'TPO2', amount: 3000, ageHours: 1 });
    const payBefore = payOrderCalls.length;
    await reconcilePendingPayments();
    const call = payOrderCalls.slice(payBefore).find((c) => c.orderId === 'FB2N3');
    assert.ok(call, 'reconcile ran PayOrder for the closed check');
    assert.ok(call!.paymentIds.includes('TPO2') && call!.paymentIds.includes('T-POSNATIVE3'),
      `reconcile PayOrder list must union DB ids with the order's tenders (got ${call!.paymentIds.join(',')})`);
  });

  it('FB2-C M4: markManualReview is idempotent — a second reconcile pass writes no second audit row', async () => {
    await seedCheck('FB2M4', 5000);
    const rowId = await seedPending(checkIds.FB2M4, { ref: 'T-GONE2', amount: 5000, ageHours: 25 });
    await reconcilePendingPayments();
    const auditCount = async () => (await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'reconcile_manual_review' AND target = $1`,
      [checkIds.FB2M4])).rows[0].n;
    assert.equal(await auditCount(), 1, 'first pass persisted exactly one audit row');
    const marker1 = (await query<{ reconcile_review: string | null }>(
      `SELECT reconcile_review FROM checks WHERE id = $1`, [checkIds.FB2M4])).rows[0].reconcile_review;
    assert.ok(marker1?.includes('MANUAL REVIEW'));
    // Force the row due again (defeat the backoff window) and re-run:
    // the same manual-review outcome must NOT duplicate the audit row.
    await query(`UPDATE payments SET last_reconcile_at = '2000-01-01T00:00:00Z' WHERE id = $1`, [rowId]);
    await reconcilePendingPayments();
    assert.equal(await auditCount(), 1, 'second pass with the same outcome wrote no duplicate audit row');
    const marker2 = (await query<{ reconcile_review: string | null }>(
      `SELECT reconcile_review FROM checks WHERE id = $1`, [checkIds.FB2M4])).rows[0].reconcile_review;
    assert.equal(marker2, marker1, 'the marker itself is unchanged');
  });

  it('FB2-C L4: a FAILED reconcile PayOrder lands in the manual-review branch (marker + audit)', async () => {
    await seedCheck('FB2PF', 5000);
    orders.get('FB2PF')!.tenders.push({ id: 'TPF', amount: 5000, tip: 0 });
    await seedPending(checkIds.FB2PF, { ref: 'TPF', amount: 5000, ageHours: 1 });
    payOrderFailures = 1; // reconcile's own PayOrder capture blows up
    await reconcilePendingPayments();
    const chk = await query<{ reconcile_review: string | null }>(
      `SELECT reconcile_review FROM checks WHERE id = $1`, [checkIds.FB2PF]);
    assert.ok(chk.rows[0].reconcile_review?.includes('PayOrder capture failed'),
      `failed PayOrder must persist the manual-review marker (got ${JSON.stringify(chk.rows[0].reconcile_review)})`);
    const audit = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'reconcile_manual_review' AND target = $1`,
      [checkIds.FB2PF]);
    assert.equal(audit.rows[0].n, 1, 'and exactly one audit row');
  });

  it('FB2-C M3b (A-H1 server half): a replay whose amount now exceeds the remaining returns the LANDED result, not a 400', async () => {
    await seedCheck('FB2RP', 5000);
    const key = randomUUID();
    const chargesBefore = createPaymentCalls;
    const first = await payCheck({
      checkRef: 'FB2RP', checkId: checkIds.FB2RP, mode: 'custom', amountCents: 5000, tipCents: 0,
      idempotencyKey: key, source: { kind: 'external', label: 'CASH' },
    });
    assert.equal(first.checkState, 'COMPLETED', 'the original payment landed and closed the check (remaining is now 0)');
    // The guest's client retries the SAME request (same key, same
    // amount). amount_cents (5000) > remaining (0): if validation ran
    // before replay this would 400 and the guest would clear its
    // stored attempt — losing a landed payment. Replay runs FIRST
    // (Phase A, payments.ts) and returns the stored outcome.
    const replay = await payCheck({
      checkRef: 'FB2RP', checkId: checkIds.FB2RP, mode: 'custom', amountCents: 5000, tipCents: 0,
      idempotencyKey: key, source: { kind: 'external', label: 'CASH' },
    });
    assert.equal(replay.replayed, true, 'the retry is recognised as a replay');
    assert.equal(replay.paymentId, first.paymentId, 'and returns the landed payment id');
    assert.equal(createPaymentCalls, chargesBefore + 1, 'no second charge was created');
  });

  it('FB2-C L4 (FPA-10 M2, CARD branch): a settle failure after a card charge landed returns the payment id + needsReconciliation', async () => {
    await seedCheck('FB2CD', 5000);
    const key = randomUUID();
    const chargesBefore = createPaymentCalls;
    // Fault injection: forbid THIS check row from completing, so the
    // completion tail throws AFTER the card charge has landed at
    // Square — the exact shape FPA-10 M2 covers. (Test-local DDL on
    // the pg-mem database, scoped to this one check so the already-
    // completed checks from earlier tests don't violate it; dropped
    // in the finally.)
    await query(`ALTER TABLE checks ADD CONSTRAINT fb2_cd_no_complete CHECK (state <> 'COMPLETED' OR id <> '${checkIds.FB2CD}')`);
    let first: Awaited<ReturnType<typeof payCheck>>;
    try {
      first = await payCheck({
        checkRef: 'FB2CD', checkId: checkIds.FB2CD, mode: 'full', tipCents: 0,
        idempotencyKey: key, source: { kind: 'card', nonce: 'cnon:card-nonce-ok' },
      });
    } finally {
      await query(`ALTER TABLE checks DROP CONSTRAINT fb2_cd_no_complete`);
    }
    assert.equal(createPaymentCalls, chargesBefore + 1, 'exactly one card charge was created');
    assert.ok(first!.paymentId.startsWith('FB2PAY'), `the landed card payment id is returned, not a 409 (got ${first!.paymentId})`);
    assert.equal(first!.needsReconciliation, true, 'the caller is told the settle needs reconciliation');
    const row = await query<{ status: string; pos_tender_ref: string }>(
      `SELECT status, pos_tender_ref FROM payments WHERE idempotency_key = $1`, [key]);
    assert.notEqual(row.rows[0].status, 'FAILED', 'a landed card charge is never marked FAILED');
    assert.equal(row.rows[0].pos_tender_ref, first!.paymentId, 'with its tender ref persisted for reconcile');
    // Same-key retry after the fault clears: no re-charge.
    const retry = await payCheck({
      checkRef: 'FB2CD', checkId: checkIds.FB2CD, mode: 'full', tipCents: 0,
      idempotencyKey: key, source: { kind: 'card', nonce: 'cnon:card-nonce-ok' },
    });
    assert.equal(retry.paymentId, first!.paymentId);
    assert.equal(createPaymentCalls, chargesBefore + 1, 'the retry did NOT charge the card again');
  });
});
