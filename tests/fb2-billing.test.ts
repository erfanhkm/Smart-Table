// Fix Batch 2 — billing service (FPA-08 M1/M2/M3) tests (pg-mem + mocked Square fetch).
//
// Proves:
//  M1. effectivePlan: '' status + null paid-through returns 'subscription'
//      ONLY when the row has a square_subscription_id; a subscription-less
//      provisioned 'subscription' row computes as 'commission', and
//      syncAllSubscriptions corrects its stored plan.
//  M2. setLocationTier on a location with a LIVE Square subscription swaps
//      the subscription onto the new tier's plan variation (replacement
//      created with the new variation, old one canceled, account row
//      repointed); a tier change with NO subscription creates none.
//      switchPlan('subscription') on an already-subscription location whose
//      live variation is stale also swaps instead of early-returning.
//  M3. A platform-side Square failure (401) during accrued-fee collection
//      releases the batch back to 'accrued' (retryable, no decline
//      backoff); a batch stuck 'charging' past 24h is durably marked
//      status='review' by resolveStuckFeeCharges.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-billing.test.ts
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = 'test-token';
process.env.SQUARE_ACCESS_TOKEN = 'plat-test-token';
process.env.SQUARE_APPLICATION_ID = 'sq0idp-test';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { encryptSecret } = await import('../src/crypto.js');
const {
  effectivePlan, ensureBillingAccount, syncAllSubscriptions, setLocationTier,
  switchPlan, processAccruedFees, resolveStuckFeeCharges,
} = await import('../src/services/billing.js');

// ---- Square platform fetch mock -------------------------------------------
interface Call { url: string; method: string; body: Record<string, unknown> }
const calls: Call[] = [];
let payBehavior: 'ok' | 'platform401' | 'platform502' = 'ok';
let retrieveBehavior: 'ok' | 'fail' | 'novariation' = 'ok';
let cancelBehavior: 'ok' | 'fail' | 'alreadycanceled' = 'ok';
let createBehavior: 'ok' | 'failonce' = 'ok';
// FB2-B round 4: per-id retrieve shapes — a subscription that reads back
// CANCELED (orphan self-clearing / already-canceled re-read), one that is
// still ACTIVE but carries a scheduled canceled_date (re-read branch),
// and one that reads PAUSED (sync-repair ACTIVE gate).
const goneIds = new Set<string>();
const schedCancelIds = new Set<string>();
const pausedIds = new Set<string>();
// FB2-A round 5 (A-R4 M1): the create response's charged_through_date is
// steerable — null = Square created the replacement invoice-first and
// reported NO charged period yet (the shape that used to wipe the paid
// tombstone). Retrieve can likewise omit it per subscription id.
let createChargedThroughDays: number | null = 30;
const noChargedThroughIds = new Set<string>();
// FB2-A round 6 (A-R5 I1/I3): the subscription SEARCH result is
// steerable (the adoption path was previously unexercised — search
// always read empty), and a hook can run inside the create call, while
// a swap is between its account read and its closing write.
let searchSubs: unknown[] = [];
let onSubCreate: (() => Promise<void> | void) | null = null;
// FB2-A round 7 (A-R6 L3): a hook inside the subscription SEARCH call
// — the search runs between switchPlanLocked's account load and its
// adoption write, so the hook can move the stored row mid-flight and
// prove the adoption decides from a write-time read, not the snapshot.
let onSubSearch: (() => Promise<void> | void) | null = null;

function futureDate(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
function callsTo(fragment: string): Call[] {
  return calls.filter((c) => c.url.includes(fragment));
}
function subCreates(): Call[] {
  return calls.filter((c) => c.method === 'POST' && /\/v2\/subscriptions$/.test(c.url));
}
function installFetch() {
  const orig = globalThis.fetch;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url, method, body });
    if (url.includes('/v2/locations')) {
      return json({ locations: [{ id: 'PLATLOC', status: 'ACTIVE', currency: 'CAD', name: 'Platform' }] });
    }
    if (url.includes('/v2/subscriptions/search')) {
      if (onSubSearch) await onSubSearch();
      return json({ subscriptions: searchSubs });
    }
    if (/\/v2\/subscriptions\/[^/]+\/cancel$/.test(url)) {
      if (cancelBehavior === 'fail') {
        return json({ errors: [{ category: 'API_ERROR', code: 'INTERNAL_SERVER_ERROR', detail: 'cancel blew up' }] }, 500);
      }
      if (cancelBehavior === 'alreadycanceled') {
        return json({ errors: [{ category: 'INVALID_REQUEST_ERROR', code: 'INVALID_REQUEST_ERROR', detail: 'Subscription is already canceled.' }] }, 400);
      }
      return json({ subscription: { id: 'SUB-OLD', status: 'CANCELED', canceled_date: futureDate(30) } });
    }
    if (/\/v2\/subscriptions$/.test(url) && method === 'POST') {
      if (createBehavior === 'failonce') {
        createBehavior = 'ok';
        return json({ errors: [{ category: 'API_ERROR', code: 'INTERNAL_SERVER_ERROR', detail: 'create blew up' }] }, 500);
      }
      if (onSubCreate) await onSubCreate();
      return json({
        subscription: {
          id: 'SUB-NEW', status: 'ACTIVE',
          ...(createChargedThroughDays === null
            ? {}
            : { charged_through_date: futureDate(createChargedThroughDays) }),
          plan_variation_id: body.plan_variation_id,
        },
      });
    }
    if (/\/v2\/subscriptions\/[^/]+$/.test(url)) {
      if (retrieveBehavior === 'fail') {
        return json({ errors: [{ category: 'API_ERROR', code: 'INTERNAL_SERVER_ERROR', detail: 'retrieve blew up' }] }, 500);
      }
      if (retrieveBehavior === 'novariation') {
        // A subscription object with NO plan_variation_id at all.
        return json({
          subscription: { id: url.split('/').pop(), status: 'ACTIVE', charged_through_date: futureDate(30) },
        });
      }
      const rid = url.split('/').pop() as string;
      if (goneIds.has(rid)) {
        return json({
          subscription: {
            id: rid, status: 'CANCELED', canceled_date: futureDate(0),
            charged_through_date: futureDate(30), plan_variation_id: 'VAR-OLD',
          },
        });
      }
      if (schedCancelIds.has(rid)) {
        return json({
          subscription: {
            id: rid, status: 'ACTIVE', canceled_date: futureDate(10),
            charged_through_date: futureDate(30), plan_variation_id: 'VAR-OLD',
          },
        });
      }
      if (pausedIds.has(rid)) {
        return json({
          subscription: {
            id: rid, status: 'PAUSED',
            charged_through_date: futureDate(30), plan_variation_id: 'VAR-OLD',
          },
        });
      }
      // retrieve: the seeded "old" subscriptions still sit on the old variation; anything else is current
      const variation = ['SUB-OLD', 'SUB-DRIFT', 'SUB-ORPH', 'SUB-DEAD'].some((p) => url.includes(p)) ? 'VAR-OLD' : 'VAR-NEW';
      return json({
        subscription: {
          id: url.split('/').pop(), status: 'ACTIVE',
          ...(noChargedThroughIds.has(rid) ? {} : { charged_through_date: futureDate(30) }),
          plan_variation_id: variation,
        },
      });
    }
    if (url.includes('/v2/catalog/object')) {
      return json({ catalog_object: { id: body?.object?.type === 'SUBSCRIPTION_PLAN' ? 'PLAN1' : 'VAR-NEW' } });
    }
    if (url.includes('/v2/customers')) return json({ customer: { id: 'CUST1' } });
    if (url.includes('/v2/cards')) return json({ card: { id: 'CARD1', card_brand: 'VISA', last_4: '4242' } });
    if (url.includes('/v2/payments')) {
      if (payBehavior === 'platform401') {
        return json({ errors: [{ category: 'AUTHENTICATION_ERROR', code: 'UNAUTHORIZED', detail: 'platform token revoked' }] }, 401);
      }
      if (payBehavior === 'platform502') {
        return json({ errors: [{ category: 'API_ERROR', code: 'BAD_GATEWAY', detail: 'upstream exploded' }] }, 502);
      }
      return json({ payment: { id: 'PLATPAY1', status: 'COMPLETED' } });
    }
    return json({ errors: [{ code: 'NOT_FOUND', detail: 'unexpected in test' }] }, 404);
  }) as typeof fetch;
  return () => { globalThis.fetch = orig; };
}

// ---- seed -------------------------------------------------------------------
const MERCHANT = 'm-fb2';
async function seedLocation(loc: string, tier?: string) {
  await query(
    `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency${tier ? ', tier' : ''})
     VALUES ($1,$2,'square',$3,$3,$4,'CAD'${tier ? ',$5' : ''})`,
    tier ? [loc, MERCHANT, `SQ-${loc}`, `House ${loc}`, tier] : [loc, MERCHANT, `SQ-${loc}`, `House ${loc}`],
  );
}
async function setCard(loc: string) {
  await ensureBillingAccount(loc);
  await query(
    `UPDATE billing_accounts SET square_customer_id = 'CUST1', square_card_id = 'CARD1' WHERE location_id = $1`,
    [loc],
  );
}
// FB2-B round 4 (R3-H1): pending-swap marker helpers — the marker is the
// only thing that licenses the scheduled sync to run a variation swap.
async function seedPendingSwap(loc: string, reason = 'read_abort') {
  await query(
    `INSERT INTO billing_settings(key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [`pending_swap:${loc}`, JSON.stringify({
      desired_variation_id: 'VAR-NEW', tier: 'base', reason, marked_at: new Date().toISOString(),
    })],
  );
}
async function pendingSwap(loc: string): Promise<Record<string, string> | null> {
  const r = await query<{ value: string }>(
    `SELECT value FROM billing_settings WHERE key = $1`, [`pending_swap:${loc}`],
  );
  return r.rows.length ? JSON.parse(r.rows[0].value) as Record<string, string> : null;
}
async function flushPendingSwaps() {
  await query(`DELETE FROM billing_settings WHERE key LIKE 'pending_swap:%'`);
}

describe('FB2 billing (FPA-08 M1/M2/M3)', () => {
  before(async () => {
    installFetch();
    await migrate();
    await query(
      `INSERT INTO merchants(id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
       VALUES ($1,'square','sq-merchant',$2,$3)`,
      [MERCHANT, encryptSecret('x'), encryptSecret('x')],
    );
  });

  it('M1: effectivePlan ""+null shortcut requires a square_subscription_id', () => {
    const base = {
      location_id: 'loc-unit', plan: 'subscription', pending_plan: null,
      commission_bps: 200, subscription_price_cents: 9900, currency: 'CAD',
      square_customer_id: null, square_card_id: null,
      square_subscription_id: null, subscription_status: '',
      subscription_paid_through: null, fee_charge_failures: 0, fee_charge_next_attempt_at: null,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    assert.equal(effectivePlan(base), 'commission', 'subscription-less provisioned row must NOT read as paid');
    assert.equal(
      effectivePlan({ ...base, square_subscription_id: 'SUB-X' }),
      'subscription',
      'a row WITH a subscription id keeps the just-created shortcut',
    );
    assert.equal(
      effectivePlan({ ...base, subscription_status: null }),
      'commission',
      'null status behaves like "" for a subscription-less row',
    );
  });

  it('M1: syncAllSubscriptions corrects a subscription-less stored plan', async () => {
    const loc = 'loc-fb2-m1';
    await seedLocation(loc);
    await ensureBillingAccount(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', subscription_status = NULL, subscription_paid_through = NULL, square_subscription_id = NULL WHERE location_id = $1`,
      [loc],
    );
    await syncAllSubscriptions();
    const r = await query<{ plan: string }>(`SELECT plan FROM billing_accounts WHERE location_id = $1`, [loc]);
    assert.equal(r.rows[0].plan, 'commission', 'stored plan corrected to the computed plan');
  });

  it('M2: tier change swaps a LIVE subscription onto the new tier variation', async () => {
    const loc = 'loc-fb2-m2';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    calls.length = 0;
    const state = await setLocationTier(loc, 'base');
    assert.equal(state.tier, 'base');
    assert.equal(state.account.subscription_price_cents, 9900);
    const creates = subCreates();
    assert.equal(creates.length, 1, 'exactly one replacement subscription created');
    assert.equal(creates[0].body.plan_variation_id, 'VAR-NEW', 'replacement is on the new tier variation');
    const cancels = calls.filter((c) => c.url.includes('/v2/subscriptions/SUB-OLD/cancel'));
    assert.equal(cancels.length, 1, 'old subscription canceled');
    assert.equal(state.account.square_subscription_id, 'SUB-NEW', 'account row points at the replacement');
  });

  it('M2: tier change with NO subscription creates none (path unchanged)', async () => {
    const loc = 'loc-fb2-m2-nosub';
    await seedLocation(loc, 'starter');
    await ensureBillingAccount(loc);
    calls.length = 0;
    const state = await setLocationTier(loc, 'base');
    assert.equal(state.tier, 'base');
    assert.equal(subCreates().length, 0);
    assert.equal(state.account.square_subscription_id, null);
  });

  it('M2: switchPlan(subscription) swaps a stale variation instead of early-returning', async () => {
    const loc = 'loc-fb2-m2-switch';
    await seedLocation(loc, 'base');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    calls.length = 0;
    const state = await switchPlan(loc, 'subscription');
    assert.equal(subCreates().length, 1, 'stale variation was swapped, not early-returned');
    assert.equal(state.account.square_subscription_id, 'SUB-NEW');
  });

  it('M3b: platform-side 401 releases the fee claim back to accrued, no backoff', async () => {
    const loc = 'loc-fb2-m3';
    await seedLocation(loc);
    await setCard(loc);
    await query(
      `INSERT INTO fee_ledger(id, location_id, payment_row_id, charge_cents, fee_cents, currency, method, status)
       VALUES ($1,$2,$3,300000,6000,'CAD','accrued','accrued')`,
      [randomUUID(), loc, randomUUID()],
    );
    payBehavior = 'platform401';
    const r = await processAccruedFees();
    assert.equal(r.locationsCharged, 0);
    const rows = await query<{ status: string; batch_id: string | null }>(
      `SELECT status, batch_id FROM fee_ledger WHERE location_id = $1`, [loc],
    );
    assert.ok(rows.rows.every((x) => x.status === 'accrued' && !x.batch_id), 'batch released to accrued, not stranded in charging');
    const acct = await query<{ fee_charge_failures: number; fee_charge_next_attempt_at: string | null }>(
      `SELECT fee_charge_failures, fee_charge_next_attempt_at FROM billing_accounts WHERE location_id = $1`, [loc],
    );
    assert.equal(acct.rows[0].fee_charge_failures, 0, 'platform failure must not climb the decline backoff');
    // B-L5: the released platform failure parks the location for the
    // 1h cooldown instead of being retried on every sweep.
    const cooldown = acct.rows[0].fee_charge_next_attempt_at;
    assert.ok(cooldown, 'B-L5: a platform-failure cooldown is recorded');
    const cooldownMs = new Date(cooldown as string).getTime() - Date.now();
    assert.ok(cooldownMs > 30 * 60_000 && cooldownMs <= 61 * 60_000,
      `cooldown is ~1h out (got ${(cooldownMs / 60_000).toFixed(1)} min)`);
    // While the cooldown runs, a sweep does NOT retry the location:
    payBehavior = 'ok';
    const parked = await processAccruedFees();
    assert.equal(parked.locationsCharged, 0, 'cooldown parks the location');
    // Once the cooldown has passed, the released fees collect:
    await query(
      `UPDATE billing_accounts SET fee_charge_next_attempt_at = now() - interval '1 minute' WHERE location_id = $1`, [loc],
    );
    const r2 = await processAccruedFees();
    assert.equal(r2.locationsCharged, 1, 'released fees collect after the cooldown');
    const rows2 = await query<{ status: string }>(`SELECT status FROM fee_ledger WHERE location_id = $1`, [loc]);
    assert.ok(rows2.rows.every((x) => x.status === 'charged'));
  });

  it('B-H1: a Square 502 does NOT release the fee claim — the batch stays charging for the resolver', async () => {
    const loc = 'loc-fb2-h1-502';
    await seedLocation(loc);
    await setCard(loc);
    await query(
      `INSERT INTO fee_ledger(id, location_id, payment_row_id, charge_cents, fee_cents, currency, method, status)
       VALUES ($1,$2,$3,300000,6000,'CAD','accrued','accrued')`,
      [randomUUID(), loc, randomUUID()],
    );
    payBehavior = 'platform502';
    calls.length = 0;
    const r = await processAccruedFees();
    assert.equal(r.locationsCharged, 0);
    const rows = await query<{ status: string; batch_id: string | null }>(
      `SELECT status, batch_id FROM fee_ledger WHERE location_id = $1`, [loc],
    );
    assert.equal(rows.rows[0].status, 'charging',
      'a 5xx outcome is unconfirmed: the claim is NOT released (a fresh batch would rotate the idempotency key)');
    const batchId = rows.rows[0].batch_id;
    assert.ok(batchId, 'the batch id is kept for the resolver');
    const firstKey = callsTo('/v2/payments')[0]?.body.idempotency_key;
    assert.equal(firstKey, `fees-${batchId}`, 'the original charge used the batch key');

    // A later collection sweep must not touch the held rows (they are
    // not 'accrued'), so no second charge attempt happens:
    const again = await processAccruedFees();
    assert.equal(again.locationsCharged, 0);
    assert.equal(callsTo('/v2/payments').length, 1, 'no re-charge under a fresh batch/key');

    // The resolver re-sends under the ORIGINAL key once the batch is
    // old enough, and settles from the response:
    await query(
      `UPDATE fee_ledger SET claimed_at = now() - interval '20 minutes' WHERE location_id = $1`, [loc],
    );
    payBehavior = 'ok';
    const resolved = await resolveStuckFeeCharges();
    assert.ok(resolved.resolved >= 1, 'the stuck batch resolves');
    const resendKeys = callsTo('/v2/payments').map((c) => c.body.idempotency_key);
    assert.ok(resendKeys.every((k) => k === `fees-${batchId}`),
      'every attempt for these fees used the ORIGINAL batch key — no rotation, no double charge');
    const after = await query<{ status: string }>(`SELECT status FROM fee_ledger WHERE location_id = $1`, [loc]);
    assert.ok(after.rows.every((x) => x.status === 'charged'), 'the fees settle as charged');
  });

  it('B-M1: a failed subscription read ABORTS the variation swap (nothing created, nothing canceled)', async () => {
    const loc = 'loc-fb2-m1-swap';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    retrieveBehavior = 'fail';
    calls.length = 0;
    try {
      const state = await setLocationTier(loc, 'base');
      assert.equal(state.tier, 'base', 'the tier change itself still commits');
      assert.equal(subCreates().length, 0, 'no replacement subscription was created on an unreadable current state');
      assert.equal(calls.filter((c) => c.url.includes('/cancel')).length, 0, 'the live subscription was not canceled');
      assert.equal(state.account.square_subscription_id, 'SUB-OLD', 'the account still points at the live subscription');
      // FB2-B round 4 (R3-H1): the abort leaves a pending-swap marker —
      // it, and only it, licenses the scheduled sync to retry the swap.
      const marker = await pendingSwap(loc);
      assert.ok(marker, 'the aborted swap records a pending-swap marker');
      assert.equal(marker.reason, 'read_abort');
    } finally {
      retrieveBehavior = 'ok';
    }
  });

  it('B-M2: a failed cancel PERSISTS the orphaned subscription id for the founder', async () => {
    const loc = 'loc-fb2-m2-orphan';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    cancelBehavior = 'fail';
    calls.length = 0;
    try {
      const state = await setLocationTier(loc, 'base');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW', 'the account moved to the replacement');
      // R2-L2: the record is keyed by the orphaned SUBSCRIPTION id.
      const rec = await query<{ value: string }>(
        `SELECT value FROM billing_settings WHERE key = $1`, [`orphaned_subscription:SUB-OLD`],
      );
      assert.equal(rec.rows.length, 1, 'the orphan is durably recorded, not just logged');
      const parsed = JSON.parse(rec.rows[0].value) as Record<string, string>;
      assert.equal(parsed.orphaned_subscription_id, 'SUB-OLD', 'the orphan id is the old subscription');
      assert.equal(parsed.replacement_subscription_id, 'SUB-NEW');
      assert.equal(parsed.location_id, loc);
    } finally {
      cancelBehavior = 'ok';
    }
  });

  it('M3c: a batch stuck charging past 24h is durably marked review', async () => {
    const loc = 'loc-fb2-m3c';
    await seedLocation(loc);
    await setCard(loc);
    const batchId = randomUUID();
    await query(
      `INSERT INTO fee_ledger(id, location_id, payment_row_id, charge_cents, fee_cents, currency, method, status, batch_id, claimed_at)
       VALUES ($1,$2,$3,300000,6000,'CAD','accrued','charging',$4, now() - interval '25 hours')`,
      [randomUUID(), loc, randomUUID(), batchId],
    );
    calls.length = 0;
    const r = await resolveStuckFeeCharges();
    assert.ok(r.manualReview >= 1);
    const rows = await query<{ status: string; batch_id: string | null }>(
      `SELECT status, batch_id FROM fee_ledger WHERE location_id = $1`, [loc],
    );
    assert.ok(rows.rows.every((x) => x.status === 'review'), 'stuck rows carry the durable review status');
    assert.equal(rows.rows[0].batch_id, batchId, 'batch id kept for traceability');
    assert.equal(callsTo('/v2/payments').length, 0, 'past-window batches are never re-sent (would risk a double charge)');
    const r2 = await resolveStuckFeeCharges();
    assert.equal(r2.manualReview, 0, 'review rows are not re-counted/re-alerted on every sweep');
  });

  // ---- FB2-B round 3 (verdict on the correction round) ---------------------

  it('R2-L1: a subscription with NO plan_variation_id aborts the swap (no create, no cancel)', async () => {
    const loc = 'loc-fb2-r3-l1';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-NOVAR',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    retrieveBehavior = 'novariation';
    calls.length = 0;
    try {
      const state = await setLocationTier(loc, 'base');
      assert.equal(state.tier, 'base', 'the tier change itself still commits');
      assert.equal(subCreates().length, 0, 'an unknown variation must not read as "differs" — nothing created');
      assert.equal(calls.filter((c) => c.url.includes('/cancel')).length, 0, 'nothing canceled');
      assert.equal(state.account.square_subscription_id, 'SUB-NOVAR', 'the account still points at the live subscription');
    } finally {
      retrieveBehavior = 'ok';
    }
  });

  it('R2-L2: a cancel that failed because the subscription is ALREADY canceled records no orphan', async () => {
    const loc = 'loc-fb2-r3-l2-dead';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-DEAD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // Clean any record an earlier test may have left under this id.
    await query(`DELETE FROM billing_settings WHERE key = 'orphaned_subscription:SUB-DEAD'`);
    cancelBehavior = 'alreadycanceled';
    calls.length = 0;
    try {
      const state = await setLocationTier(loc, 'base');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW', 'the swap still completes onto the replacement');
      const rec = await query(
        `SELECT key FROM billing_settings WHERE key = 'orphaned_subscription:SUB-DEAD'`,
      );
      assert.equal(rec.rows.length, 0, 'an already-canceled subscription is not an orphan — nothing is double-billing');
    } finally {
      cancelBehavior = 'ok';
    }
  });

  it('R2-L2: two orphans at different locations keep separate records (keyed by subscription id)', async () => {
    for (const [loc, sub] of [['loc-fb2-r3-l2-a', 'SUB-ORPH-A'], ['loc-fb2-r3-l2-b', 'SUB-ORPH-B']] as const) {
      await seedLocation(loc, 'starter');
      await setCard(loc);
      await query(
        `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = $2,
           subscription_status = 'ACTIVE', subscription_paid_through = $3 WHERE location_id = $1`,
        [loc, sub, futureDate(30)],
      );
      await query(`DELETE FROM billing_settings WHERE key = $1`, [`orphaned_subscription:${sub}`]);
    }
    cancelBehavior = 'fail';
    try {
      await setLocationTier('loc-fb2-r3-l2-a', 'base');
      await setLocationTier('loc-fb2-r3-l2-b', 'base');
    } finally {
      cancelBehavior = 'ok';
    }
    const keys = await query<{ key: string }>(
      `SELECT key FROM billing_settings WHERE key IN ('orphaned_subscription:SUB-ORPH-A', 'orphaned_subscription:SUB-ORPH-B')`,
    );
    assert.equal(keys.rows.length, 2, 'each orphan has its own record — the second did not overwrite the first');
    const byLoc = await query(
      `SELECT key FROM billing_settings WHERE key IN ('orphaned_subscription:loc-fb2-r3-l2-a', 'orphaned_subscription:loc-fb2-r3-l2-b')`,
    );
    assert.equal(byLoc.rows.length, 0, 'records are NOT keyed by location id anymore');
  });

  it('R2-M1/R3-H1: the scheduled sync repairs variation drift for a MARKED location', async () => {
    const loc = 'loc-fb2-r3-m1-drift';
    await seedLocation(loc, 'base');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-DRIFT',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // Round 4: drift alone no longer licenses an unattended swap — the
    // pending-swap marker (here standing in for an earlier aborted swap)
    // is what the sync acts on.
    await seedPendingSwap(loc);
    calls.length = 0;
    await syncAllSubscriptions();
    const acct = await query<{ square_subscription_id: string }>(
      `SELECT square_subscription_id FROM billing_accounts WHERE location_id = $1`, [loc],
    );
    assert.equal(acct.rows[0].square_subscription_id, 'SUB-NEW', 'the sync swapped the drifted subscription onto the desired variation');
    assert.equal(
      calls.filter((c) => c.url.includes('/v2/subscriptions/SUB-DRIFT/cancel')).length, 1,
      'the drifted subscription was canceled exactly once',
    );
    assert.equal(await pendingSwap(loc), null, 'a completed swap clears its marker');
  });

  it('R2-M1: the sync does NOT swap when the subscription read fails (abort holds in the repair path)', async () => {
    const loc = 'loc-fb2-r3-m1-abort';
    await seedLocation(loc, 'base');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-DRIFT2',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    await seedPendingSwap(loc);
    retrieveBehavior = 'fail';
    calls.length = 0;
    try {
      await syncAllSubscriptions();
      assert.equal(subCreates().length, 0, 'no replacement created while the live state is unreadable');
      assert.equal(calls.filter((c) => c.url.includes('/cancel')).length, 0, 'nothing canceled');
      const acct = await query<{ square_subscription_id: string }>(
        `SELECT square_subscription_id FROM billing_accounts WHERE location_id = $1`, [loc],
      );
      assert.equal(acct.rows[0].square_subscription_id, 'SUB-DRIFT2', 'the account is untouched');
      assert.ok(await pendingSwap(loc), 'a failed retry KEEPS the marker armed for the next sync');
    } finally {
      retrieveBehavior = 'ok';
    }
  });

  it('R2-M1: a create that throws AFTER the tier commits is repaired by the next sync', async () => {
    const loc = 'loc-fb2-r3-m1-create';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-DRIFT3',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    createBehavior = 'failonce';
    await assert.rejects(() => setLocationTier(loc, 'base'), 'the failed create surfaces to the caller');
    const tierRow = await query<{ tier: string }>(`SELECT tier FROM locations WHERE id = $1`, [loc]);
    assert.equal(tierRow.rows[0].tier, 'base', 'the tier change committed before the create failed');
    const before = await query<{ square_subscription_id: string }>(
      `SELECT square_subscription_id FROM billing_accounts WHERE location_id = $1`, [loc],
    );
    assert.equal(before.rows[0].square_subscription_id, 'SUB-DRIFT3', 'still on the old subscription/variation');
    // FB2-B round 4 (R3-H1): the failed create itself recorded the
    // marker — that marker is what licenses the sync's retry below.
    const marker = await pendingSwap(loc);
    assert.ok(marker, 'the failed create records a pending-swap marker');
    assert.equal(marker.reason, 'create_failed');
    // Re-selecting the tier is a no-op — the SYNC is the retry path.
    await syncAllSubscriptions();
    const after = await query<{ square_subscription_id: string }>(
      `SELECT square_subscription_id FROM billing_accounts WHERE location_id = $1`, [loc],
    );
    assert.equal(after.rows[0].square_subscription_id, 'SUB-NEW', 'the sync retried the swap and re-priced the subscription');
    assert.equal(await pendingSwap(loc), null, 'the completed retry clears the marker');
  });

  // ---- FB2-B round 4 (verdict on round 3) --------------------------------

  it('R3-H1: drift WITHOUT a pending-swap marker is left alone by the sync (no churn)', async () => {
    const loc = 'loc-fb2-r4-nomarker';
    await seedLocation(loc, 'base');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-DRIFT4',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // Isolate: no location may carry a marker into this sync (markers
    // left by earlier tests would license THEIR repairs, not this one's).
    await flushPendingSwaps();
    calls.length = 0;
    await syncAllSubscriptions();
    assert.equal(subCreates().length, 0, 'unmarked drift is never auto-swapped — no replacement created');
    assert.equal(calls.filter((c) => c.url.includes('/cancel')).length, 0, 'nothing canceled');
    const acct = await query<{ square_subscription_id: string }>(
      `SELECT square_subscription_id FROM billing_accounts WHERE location_id = $1`, [loc],
    );
    assert.equal(acct.rows[0].square_subscription_id, 'SUB-DRIFT4', 'the account is exactly as the founder left it');
  });

  it('R3-L1: the sync repair leaves a PAUSED subscription untouched (marker kept)', async () => {
    const loc = 'loc-fb2-r4-paused';
    await seedLocation(loc, 'base');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-PAUSED-1',
         subscription_status = 'PAUSED', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    pausedIds.add('SUB-PAUSED-1');
    await flushPendingSwaps();
    await seedPendingSwap(loc);
    calls.length = 0;
    try {
      await syncAllSubscriptions();
      assert.equal(subCreates().length, 0, 'a PAUSED subscription gets no ACTIVE replacement — billing must not silently resume');
      assert.equal(calls.filter((c) => c.url.includes('/cancel')).length, 0, 'nothing canceled');
      const acct = await query<{ square_subscription_id: string }>(
        `SELECT square_subscription_id FROM billing_accounts WHERE location_id = $1`, [loc],
      );
      assert.equal(acct.rows[0].square_subscription_id, 'SUB-PAUSED-1', 'the account is untouched');
      assert.ok(await pendingSwap(loc), 'the deferred repair keeps its marker for a later sync');
    } finally {
      pausedIds.delete('SUB-PAUSED-1');
    }
  });

  it('R3-L2: the sync clears an orphan record once the orphan reads CANCELED — and keeps it while it reads ACTIVE', async () => {
    goneIds.add('SUB-GONE-CLEAR');
    await query(
      `INSERT INTO billing_settings(key, value) VALUES ('orphaned_subscription:SUB-GONE-CLEAR', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ orphaned_subscription_id: 'SUB-GONE-CLEAR', location_id: 'loc-fb2-r4-orphan' })],
    );
    await query(
      `INSERT INTO billing_settings(key, value) VALUES ('orphaned_subscription:SUB-ORPH-LIVE', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({ orphaned_subscription_id: 'SUB-ORPH-LIVE', location_id: 'loc-fb2-r4-orphan' })],
    );
    try {
      await syncAllSubscriptions();
      const gone = await query(`SELECT key FROM billing_settings WHERE key = 'orphaned_subscription:SUB-GONE-CLEAR'`);
      assert.equal(gone.rows.length, 0, 'an orphan that now reads CANCELED is no longer billing — its record is cleared');
      const live = await query(`SELECT key FROM billing_settings WHERE key = 'orphaned_subscription:SUB-ORPH-LIVE'`);
      assert.equal(live.rows.length, 1, 'an orphan that still reads ACTIVE keeps its record');
    } finally {
      goneIds.delete('SUB-GONE-CLEAR');
    }
  });

  it('R3-L3: a failed cancel whose re-read shows CANCELED records no orphan (re-read branch)', async () => {
    const loc = 'loc-fb2-r4-reread-status';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-GONE-STATUS',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    await query(`DELETE FROM billing_settings WHERE key = 'orphaned_subscription:SUB-GONE-STATUS'`);
    goneIds.add('SUB-GONE-STATUS');
    cancelBehavior = 'fail'; // generic detail — the error-detail branch does NOT fire
    calls.length = 0;
    try {
      const state = await setLocationTier(loc, 'base');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW', 'the swap completes onto the replacement');
      const rec = await query(`SELECT key FROM billing_settings WHERE key = 'orphaned_subscription:SUB-GONE-STATUS'`);
      assert.equal(rec.rows.length, 0, 'the re-read proves the old subscription is CANCELED — no orphan is recorded');
    } finally {
      cancelBehavior = 'ok';
      goneIds.delete('SUB-GONE-STATUS');
    }
  });

  it('R3-L3: a failed cancel whose re-read shows a scheduled canceled_date records no orphan (re-read branch)', async () => {
    const loc = 'loc-fb2-r4-reread-date';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-GONE-DATE',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    await query(`DELETE FROM billing_settings WHERE key = 'orphaned_subscription:SUB-GONE-DATE'`);
    schedCancelIds.add('SUB-GONE-DATE');
    cancelBehavior = 'fail'; // generic detail — only the re-read can save this from being an orphan
    calls.length = 0;
    try {
      const state = await setLocationTier(loc, 'base');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW', 'the swap completes onto the replacement');
      const rec = await query(`SELECT key FROM billing_settings WHERE key = 'orphaned_subscription:SUB-GONE-DATE'`);
      assert.equal(rec.rows.length, 0, 'a scheduled canceled_date means the old subscription stops billing — no orphan');
    } finally {
      cancelBehavior = 'ok';
      schedCancelIds.delete('SUB-GONE-DATE');
    }
  });

  it('R3-I2: the subscription create key is scoped to the replaced subscription (A->B->A safe, retry-stable)', async () => {
    const { createPlatformSubscription } = await import('../src/square.js');
    const base = { customerId: 'CUST1', cardId: 'CARD1', locationId: 'PLATLOC' };
    calls.length = 0;
    // Subscribe on variation A (replacing the original), flip to B, flip back to A.
    await createPlatformSubscription({ ...base, planVariationId: 'VAR-A', replacesSubscriptionId: 'SUB-ORIG' });
    await createPlatformSubscription({ ...base, planVariationId: 'VAR-B', replacesSubscriptionId: 'SUB-A' });
    await createPlatformSubscription({ ...base, planVariationId: 'VAR-A', replacesSubscriptionId: 'SUB-B' });
    // A retry of that SAME A-swap (lost response) must reuse its key.
    await createPlatformSubscription({ ...base, planVariationId: 'VAR-A', replacesSubscriptionId: 'SUB-B' });
    const keys = subCreates().map((c) => String(c.body.idempotency_key));
    assert.equal(keys.length, 4);
    assert.notEqual(keys[2], keys[0],
      'returning to variation A replaces a DIFFERENT subscription — a fresh key, so Square cannot replay the canceled original');
    assert.equal(keys[3], keys[2], 'a retry of the same swap reuses the same key (lost-response replay still lands on the same replacement)');
  });

  it('R3-I2: the variation swap passes the replaced subscription id into its create key', async () => {
    const loc = 'loc-fb2-r4-keywire';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    calls.length = 0;
    await setLocationTier(loc, 'base');
    const creates = subCreates();
    assert.equal(creates.length, 1, 'the swap created exactly one replacement');
    const expected = `st-sub-${createHash('sha256')
      .update('CUST1:VAR-NEW:CARD1:PLATLOC:SUB-OLD')
      .digest('hex').slice(0, 32)}`;
    assert.equal(creates[0].body.idempotency_key, expected,
      'the swap create key is derived with the replaced subscription id (SUB-OLD) as its final component');
  });
});

// ---- FB2-A round 5 (A-R4 M1): the paid tombstone after cancel-and-replace --
// The reviewer's truth table, in this codebase's terms: the "paid
// tombstone" is the stored subscription_paid_through — the only record
// that the current period is already PAID. The old swap stored the
// replacement's charged_through_date verbatim, so an invoice-first
// replacement (Square reports no charged period yet) left the
// tombstone UNPLACED (NULL): the stored row no longer proved the paid
// window, and the same period could be claimed again. The fix carries
// the tombstone across to the replacement (its own date wins only when
// later). These tests reproduce the table's unplaced rows (idx 2 /
// idx 5): after the cancel-and-replace, the second and third syncs
// claim 0 additional charges.
describe('FB2-A round 5 (A-R4 M1): paid tombstone carried across cancel-and-replace', () => {
  before(async () => {
    installFetch();
    await migrate();
  });

  it('unplaced row: an invoice-first replacement inherits the tombstone — syncs 2 and 3 claim 0 additional charges', async () => {
    const loc = 'loc-fb2-a5-tombstone';
    const paidThrough = futureDate(30);
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, paidThrough],
    );
    // Square creates the replacement invoice-first: NEITHER the create
    // response NOR later retrieves report a charged period yet.
    createChargedThroughDays = null;
    noChargedThroughIds.add('SUB-NEW');
    await flushPendingSwaps();
    calls.length = 0;
    try {
      await setLocationTier(loc, 'base'); // the cancel-and-replace
      assert.equal(subCreates().length, 1, 'the swap created exactly one replacement');
      let acct = await ensureBillingAccount(loc);
      assert.equal(acct.square_subscription_id, 'SUB-NEW', 'the account points at the replacement');
      assert.equal(
        acct.subscription_paid_through, paidThrough,
        'the paid tombstone was carried across to the replacement (the old code stored NULL here)',
      );
      // The reviewer's second and third syncs: no new subscription, no
      // charge, and the tombstone still stands.
      calls.length = 0;
      await syncAllSubscriptions();
      await syncAllSubscriptions();
      assert.equal(subCreates().length, 0, 'syncs 2 and 3 created no further replacement — 0 additional charges');
      assert.equal(callsTo('/v2/payments').length, 0, 'syncs 2 and 3 charged nothing');
      acct = await ensureBillingAccount(loc);
      assert.equal(acct.subscription_paid_through, paidThrough, 'the tombstone survives both syncs');
      assert.equal(effectivePlan(acct), 'subscription', 'the paid window still reads as covered, not lapsed');
    } finally {
      createChargedThroughDays = 30;
      noChargedThroughIds.delete('SUB-NEW');
    }
  });

  it('the tombstone never regresses: a replacement reporting an EARLIER charged-through keeps the old date', async () => {
    const loc = 'loc-fb2-a5-noregress';
    const paidThrough = futureDate(30);
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, paidThrough],
    );
    createChargedThroughDays = 10; // replacement reports a SHORTER paid window than the old sub had
    calls.length = 0;
    try {
      await setLocationTier(loc, 'base');
      assert.equal(subCreates().length, 1, 'the swap created exactly one replacement');
      const acct = await ensureBillingAccount(loc);
      assert.equal(acct.square_subscription_id, 'SUB-NEW');
      assert.equal(
        acct.subscription_paid_through, paidThrough,
        'paid-through never moves backwards across a swap — the already-paid window stays claimed',
      );
    } finally {
      createChargedThroughDays = 30;
    }
  });

  it('the replacement\u2019s own LATER charged-through still wins (the tombstone is a floor, not a freeze)', async () => {
    const loc = 'loc-fb2-a5-laterwins';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(10)],
    );
    createChargedThroughDays = 30; // the fresh full period runs past the old remainder
    calls.length = 0;
    try {
      await setLocationTier(loc, 'base');
      assert.equal(subCreates().length, 1, 'the swap created exactly one replacement');
      const acct = await ensureBillingAccount(loc);
      assert.equal(acct.square_subscription_id, 'SUB-NEW');
      assert.equal(
        acct.subscription_paid_through, futureDate(30),
        'the replacement\u2019s own charged-through (a fresh full period) is stored when it is later',
      );
    } finally {
      createChargedThroughDays = 30;
    }
  });
});

// ---- FB2-A round 6 (A-R5 I1 + I3): monotonic swap write + adoption carry --
// I1: the swap's closing paid-through write is monotonic IN SQL (a
// guarded UPDATE against the value stored at write time), not a max()
// against the swap's in-memory snapshot — a concurrent sync fold that
// advances the stored date mid-swap must survive the closing write.
// I3: the search-before-create ADOPTION write routes through
// swapPaidThrough when the adopted subscription replaces a DIFFERENT
// stored one (the crashed-swap shape); adopting the stored
// subscription itself keeps the verbatim store (scope boundary).
describe('FB2-A round 6 (A-R5 I1/I3): monotonic swap write + adoption carry', () => {
  before(async () => {
    installFetch();
    await migrate();
  });

  it('I1: a sync fold advancing paid-through MID-SWAP survives the closing write (monotonic in SQL)', async () => {
    const loc = 'loc-fb2-a6-mono';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'subscription', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // The replacement is created invoice-first: it reports NO charged
    // period, so the swap's candidate is NULL and its snapshot max()
    // is the +30d it read at swap start. Its RETRIEVE likewise omits
    // the date, so the getBillingState sync on the way out folds the
    // stored value back in (never overwrites it) — the assertion below
    // isolates the swap's closing write itself.
    createChargedThroughDays = null;
    noChargedThroughIds.add('SUB-NEW');
    // While the swap is between that read and its closing write (the
    // hook runs inside the Square create call), a concurrent
    // syncSubscription fold advances the STORED paid-through to +45d.
    onSubCreate = async () => {
      await query(
        `UPDATE billing_accounts SET subscription_paid_through = $2 WHERE location_id = $1`,
        [loc, futureDate(45)],
      );
    };
    calls.length = 0;
    try {
      await setLocationTier(loc, 'base');
      assert.equal(subCreates().length, 1, 'the swap created exactly one replacement');
      const acct = await ensureBillingAccount(loc);
      assert.equal(acct.square_subscription_id, 'SUB-NEW', 'the account points at the replacement');
      assert.equal(
        acct.subscription_paid_through, futureDate(45),
        'the mid-swap advance survives: the closing write maxes against the stored value, not the stale snapshot (the pre-fix write stored +30d here)',
      );
    } finally {
      createChargedThroughDays = 30;
      noChargedThroughIds.delete('SUB-NEW');
      onSubCreate = null;
    }
  });

  it('I3: adoption after a crashed swap carries the tombstone to the replacement', async () => {
    const loc = 'loc-fb2-a6-adopt';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    // The crashed-swap state: a swap created SUB-NEW at Square, then
    // died before its closing write — the account still points at
    // SUB-OLD with its +30d paid tombstone, on the commission plan
    // (the state a later subscribe starts from).
    await query(
      `UPDATE billing_accounts SET plan = 'commission', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // Search finds the orphaned replacement, still invoice-first: it
    // reports NO charged period of its own. Its retrieve omits the
    // date too, so the syncs on the way in and out fold the stored
    // value back in — without that, the return-path sync would
    // resurrect a wiped tombstone from the retrieve and mask the very
    // defect this test pins.
    searchSubs = [{ id: 'SUB-NEW', status: 'ACTIVE', plan_variation_id: 'VAR-NEW' }];
    noChargedThroughIds.add('SUB-NEW');
    calls.length = 0;
    try {
      const state = await switchPlan(loc, 'subscription');
      assert.equal(subCreates().length, 0, 'adoption creates nothing — the live subscription is adopted');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW', 'the account now points at the adopted replacement');
      assert.equal(
        state.account.subscription_paid_through, futureDate(30),
        'the paid tombstone was carried across the adoption (the pre-fix verbatim store wiped it to NULL)',
      );
    } finally {
      searchSubs = [];
      noChargedThroughIds.delete('SUB-NEW');
    }
  });

  it('I3 scope: adopting the SAME stored subscription keeps its own reported date verbatim', async () => {
    const loc = 'loc-fb2-a6-adopt-same';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    await query(
      `UPDATE billing_accounts SET plan = 'commission', square_subscription_id = 'SUB-NEW',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // The lost-response case: the row already names THIS subscription;
    // search returns it reporting a shorter current period (+10d).
    // There is no OTHER subscription's tombstone to carry — its own
    // reported period is authoritative and is stored verbatim. (Its
    // retrieve omits the date, so the syncs fold the stored value
    // back in and the assertion isolates the adoption write.)
    searchSubs = [{ id: 'SUB-NEW', status: 'ACTIVE', plan_variation_id: 'VAR-NEW', charged_through_date: futureDate(10) }];
    noChargedThroughIds.add('SUB-NEW');
    try {
      const state = await switchPlan(loc, 'subscription');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW');
      assert.equal(
        state.account.subscription_paid_through, futureDate(10),
        'same-subscription adoption stores the subscription\u2019s own reported date (no carry across subscriptions)',
      );
    } finally {
      searchSubs = [];
      noChargedThroughIds.delete('SUB-NEW');
    }
  });
});

// ---- FB2-A round 7 (A-R6 L3): the adoption decides from a WRITE-TIME read --
// Round 6 computed replacesStored from the acct snapshot loaded (and
// synced) at the head of switchPlanLocked — before the subscription
// search. A concurrent writer re-pointing the row between the load
// and the adoption write misclassifies the adoption both ways. Both
// tests steer the row from INSIDE the search call (the onSubSearch
// hook), i.e. after the snapshot was taken and before the write:
//  A. snapshot says SAME (row names SUB-NEW at load), the row moves
//     to SUB-OTHER mid-flight -> the adoption REPLACES the stored
//     subscription and must carry the tombstone, not store the
//     invoice-first replacement's absent date verbatim.
//  B. snapshot says DIFFERENT (row names SUB-OLD at load), the row is
//     re-pointed at SUB-NEW mid-flight (with SUB-NEW's own reported
//     period already stored by the concurrent flow) -> at write time
//     the adoption is a SAME-subscription adoption and stores
//     SUB-NEW's own date verbatim, not the snapshot's max().
// Both FAIL against the round-6 snapshot decision (A stores NULL;
// B stores +30d) and pass with the write-time read.
describe('FB2-A round 7 (A-R6 L3): adoption decides replaces-vs-same at write time', () => {
  before(async () => {
    installFetch();
    await migrate();
  });

  it('A: snapshot says same-id, the row moves mid-flight — the carry applies and the tombstone stands', async () => {
    const loc = 'loc-fb2-a7-adopt-moved';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    // At load time the row names SUB-NEW itself, with its +30d paid
    // tombstone: the snapshot classifies this as a same-subscription
    // adoption (verbatim store).
    await query(
      `UPDATE billing_accounts SET plan = 'commission', square_subscription_id = 'SUB-NEW',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // Search finds SUB-NEW, still invoice-first (no charged period of
    // its own, and its retrieve omits the date too, so the syncs fold
    // the stored value back in and the assertion isolates the
    // adoption write — the masking guard from round 6).
    searchSubs = [{ id: 'SUB-NEW', status: 'ACTIVE', plan_variation_id: 'VAR-NEW' }];
    noChargedThroughIds.add('SUB-NEW');
    // Mid-flight (inside the search call, after the snapshot): a
    // concurrent writer re-points the row at SUB-OTHER. The stored
    // paid tombstone (+30d) is now SUB-OTHER's as far as the row is
    // concerned — adopting SUB-NEW REPLACES the stored subscription.
    onSubSearch = async () => {
      await query(
        `UPDATE billing_accounts SET square_subscription_id = 'SUB-OTHER' WHERE location_id = $1`,
        [loc],
      );
    };
    calls.length = 0;
    try {
      const state = await switchPlan(loc, 'subscription');
      assert.equal(subCreates().length, 0, 'adoption creates nothing — the live subscription is adopted');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW', 'the account now points at the adopted subscription');
      assert.equal(
        state.account.subscription_paid_through, futureDate(30),
        'the adoption replaced the stored subscription at write time, so the tombstone carries (the round-6 snapshot decision stored NULL here)',
      );
    } finally {
      searchSubs = [];
      noChargedThroughIds.delete('SUB-NEW');
      onSubSearch = null;
    }
  });

  it('B: snapshot says different-id, the row is re-pointed at the adopted subscription mid-flight — its own date is stored verbatim', async () => {
    const loc = 'loc-fb2-a7-adopt-repointed';
    await seedLocation(loc, 'starter');
    await setCard(loc);
    // At load time the row names SUB-OLD with a +30d tombstone: the
    // snapshot classifies adopting SUB-NEW as a replacement (carry).
    await query(
      `UPDATE billing_accounts SET plan = 'commission', square_subscription_id = 'SUB-OLD',
         subscription_status = 'ACTIVE', subscription_paid_through = $2 WHERE location_id = $1`,
      [loc, futureDate(30)],
    );
    // Search returns SUB-NEW reporting its own current period (+10d);
    // its retrieve omits the date, so the return-path sync folds the
    // stored value back in (same masking guard as round 6).
    searchSubs = [{ id: 'SUB-NEW', status: 'ACTIVE', plan_variation_id: 'VAR-NEW', charged_through_date: futureDate(10) }];
    noChargedThroughIds.add('SUB-NEW');
    // Mid-flight: a concurrent flow has ALREADY adopted SUB-NEW —
    // the row names it and stores its reported +10d period. At write
    // time this adoption is the same-subscription case.
    onSubSearch = async () => {
      await query(
        `UPDATE billing_accounts SET square_subscription_id = 'SUB-NEW', subscription_paid_through = $2 WHERE location_id = $1`,
        [loc, futureDate(10)],
      );
    };
    calls.length = 0;
    try {
      const state = await switchPlan(loc, 'subscription');
      assert.equal(subCreates().length, 0, 'adoption creates nothing — the live subscription is adopted');
      assert.equal(state.account.square_subscription_id, 'SUB-NEW');
      assert.equal(
        state.account.subscription_paid_through, futureDate(10),
        'at write time the row already names SUB-NEW, so its own reported date is authoritative (the round-6 snapshot decision carried the stale +30d max here)',
      );
    } finally {
      searchSubs = [];
      noChargedThroughIds.delete('SUB-NEW');
      onSubSearch = null;
    }
  });
});
