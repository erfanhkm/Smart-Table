// Fix Batch 2 — FPA-06 M1: paid group-pay items become claimable again.
//
// Before the fix, releaseClaimIndexes DELETEd the payer's claims after an
// items-mode payment and item_claims had no "paid" marker, so a settled
// item reappeared as unclaimed and another device could claim it — and
// item-pay it a second time.
//
// Proves (service level, pg-mem; harness style follows tests/group-pay.test.ts):
//  1. Paying for a claimed item keeps the row as status='paid' with the
//     settling payment_id; another device cannot claim it afterwards, the
//     payer cannot unclaim it, and neither a blanket release nor a second
//     release call overwrites/removes the tombstone.
//  2. The payer's claims on items NOT paid in that payment are KEPT
//     (F4-13 behaviour, restored by the FB2 correction round, A-M1) —
//     another device cannot take them while the payer's payment settles.
//  5. A paid fingerprint is unclaimable at ANY index (A-M2): voiding an
//     earlier line item shifts the paid item to a new index, and it must
//     still not be claimable there. claimItem also returns false for the
//     payer's OWN paid row (A-H2).
//  6. FB2 round 3 (R2-H1): the paid-fingerprint gate is COUNT-AWARE —
//     two identical lines (same fingerprint) with one paid leave the
//     unpaid twin claimable; the gate closes only when every live
//     occurrence of the fingerprint is settled.
//  7. FB2 round 3 (R2-M1): listClaims never reports a paid row as
//     `mine` — not even to the payer — so a stale cached client that
//     mirrors `mine` rows into its selection cannot re-select (and
//     re-charge) a settled item.
//  8. FB2 round 4 (R3-H1): the mirrored server case — a tombstone on
//     the SECOND identical line leaves a claim on the first allowed
//     (paidCount < liveCount), while the paid line's own slot stays
//     blocked.
//  9. FB2-A round 6 (A-R5 M1): the gate counts LIVE claims too — a
//     paid tombstone at an OUT-OF-RANGE index (the payment settled at
//     an index the live bill no longer has) plus live claims on the
//     twins can never exceed the live line count: 2 live lines cap at
//     1 paid + 1 claimed (never 3 payable); 3 live lines cap at
//     1 paid + 2 claimed (never 4).
//  3. The established 3-argument call shape (pay route in customer.ts)
//     resolves payment_id from the check's latest settled payment row.
//  4. A 'paid' tombstone survives the 3-hour claim-expiry sweep and stays
//     visible in listClaims.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-grouppay.test.ts
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.PG_MEM = '1';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const gp = await import('../src/services/grouppay.js');

const DEV_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEV_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DEV_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const DEV_D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const FP0 = 'Truffle Arancini|1|6000';
const FP1 = 'Negroni|2|4000';
const FP2 = 'Tiramisu|1|1200';

async function insertPayment(checkId: string, status = 'COMPLETED'): Promise<string> {
  const id = randomUUID();
  await query(
    `INSERT INTO payments(id, check_id, amount_cents, tip_cents, split_mode, status, idempotency_key)
     VALUES ($1,$2,6000,0,'items',$3,$4)`,
    [id, checkId, status, randomUUID()],
  );
  return id;
}

async function claimRow(checkId: string, itemIndex: number) {
  const r = await query<{ status: string; payment_id: string | null; device_id: string }>(
    `SELECT status, payment_id, device_id FROM item_claims WHERE check_id = $1 AND item_index = $2`,
    [checkId, itemIndex],
  );
  return r.rows[0] ?? null;
}

describe('FPA-06 M1 — paid group-pay items stay claimed', () => {
  before(async () => { await migrate(); });

  it('paid item becomes a kept tombstone; unpaid claims of the payer are KEPT (F4-13)', async () => {
    const check = randomUUID();
    assert.equal(await gp.claimItem(check, 0, FP0, DEV_A, 1), true);
    assert.equal(await gp.claimItem(check, 1, FP1, DEV_A, 1), true);
    assert.equal(await gp.claimItem(check, 2, FP2, DEV_B, 1), true);

    const paymentId = await insertPayment(check);
    // The pay route's call shape, with the settling payment id supplied.
    await gp.releaseClaimIndexes(check, DEV_A, [0], paymentId);

    // Paid index: row KEPT, marked paid, payment linked, still A's.
    const paid = await claimRow(check, 0);
    assert.ok(paid, 'paid claim row must be kept, not deleted');
    assert.equal(paid.status, 'paid');
    assert.equal(paid.payment_id, paymentId);
    assert.equal(paid.device_id, DEV_A);

    // Unpaid index of the same payer: KEPT (A-M1 — the FB2 first cut's
    // blanket release reverted F4-13 and let another device take an
    // item the payer had claimed but not paid for in this payment).
    const kept = await claimRow(check, 1);
    assert.ok(kept && kept.status === 'claimed' && kept.device_id === DEV_A,
      'unpaid claim of the payer must survive the payment (F4-13)');
    assert.equal(await gp.claimItem(check, 1, FP1, DEV_B, 1), false,
      'kept claim still blocks another device');

    // Another device's claim is untouched.
    const other = await claimRow(check, 2);
    assert.ok(other && other.status === 'claimed' && other.device_id === DEV_B);

    // The paid item cannot be claimed by another device...
    assert.equal(await gp.claimItem(check, 0, FP0, DEV_B, 1), false, 'paid item must not be claimable by another device');
    // ...nor by the PAYER themselves (A-H2): claimItem returns false for
    // any paid row, so a re-tap never looks like a successful claim.
    assert.equal(await gp.claimItem(check, 0, FP0, DEV_A, 1), false, 'paid item must not be claimable by the payer either');
    // The paid index no longer counts as a live claim of the payer
    // (claim cap / pay snapshot must never offer it for a second items
    // payment) — but the KEPT unpaid claim at index 1 still does.
    assert.deepEqual(await gp.listDeviceClaimIndexes(check, DEV_A), [1]);

    // The bill poll still shows the paid item as claimed/settled for everyone.
    const poll = await gp.listClaims(check, DEV_B);
    const paidView = poll.find((c) => c.item_index === 0);
    assert.ok(paidView, 'paid item must stay visible in the claim list');
    assert.equal(paidView.status, 'paid');
    assert.equal(paidView.mine, false);

    // R2-M1: the PAYER's own poll view of their paid row must ALSO be
    // mine:false. The defence used to live only in the newest client
    // (applyCheckClaims skips paid rows); a tab running an older cached
    // app.js mirrors `mine` rows straight into its selection, so the
    // server now withholds the flag for paid rows outright.
    const payerPoll = await gp.listClaims(check, DEV_A);
    const payerPaidView = payerPoll.find((c) => c.item_index === 0);
    assert.ok(payerPaidView, 'paid item stays visible to the payer too');
    assert.equal(payerPaidView.status, 'paid');
    assert.equal(payerPaidView.mine, false, 'a paid row is never mine — not even for the payer (R2-M1)');
    // …while the payer's LIVE (unpaid) claim still reads mine:true.
    const payerKeptView = payerPoll.find((c) => c.item_index === 1);
    assert.ok(payerKeptView, 'the kept unpaid claim stays listed');
    assert.equal(payerKeptView.status, 'claimed');
    assert.equal(payerKeptView.mine, true, 'live claimed rows of the payer still read mine:true');

    // The payer cannot unclaim a settled item, and a blanket release of the
    // payer's claims does not remove the tombstone either.
    await gp.unclaimItem(check, 0, DEV_A);
    assert.ok(await claimRow(check, 0), 'paid tombstone must survive unclaim');
    await gp.releaseClaims(check, DEV_A);
    assert.ok(await claimRow(check, 0), 'paid tombstone must survive releaseClaims');

    // A second release call naming a different payment must not overwrite
    // the first, definitive payment_id.
    const paymentId2 = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_A, [0], paymentId2);
    assert.equal((await claimRow(check, 0))?.payment_id, paymentId, 'first payment_id is definitive');
  });

  it('3-argument call (pay route shape) resolves payment_id from the latest settled payment', async () => {
    const check = randomUUID();
    assert.equal(await gp.claimItem(check, 0, FP0, DEV_A, 1), true);
    const paymentId = await insertPayment(check, 'AUTHORIZED');
    await gp.releaseClaimIndexes(check, DEV_A, [0]);
    const row = await claimRow(check, 0);
    assert.ok(row);
    assert.equal(row.status, 'paid');
    assert.equal(row.payment_id, paymentId);
  });

  it('A-M2: a paid fingerprint stays unclaimable after the bill shifts it to a new index', async () => {
    const check = randomUUID();
    // Bill: [FP0, FP1, FP2]. DEV_A claims and pays for FP0 at index 0.
    assert.equal(await gp.claimItem(check, 0, FP0, DEV_A, 1), true);
    assert.equal(await gp.claimItem(check, 1, FP1, DEV_B, 1), true);
    const paymentId = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_A, [0], paymentId);
    assert.equal((await claimRow(check, 0))?.status, 'paid');

    // The POS voids an earlier line (or the paid item is re-keyed): the
    // settled FP0 item now sits at index 2, where NO tombstone exists.
    // Index-keyed tombstones alone would let it be claimed — and paid —
    // a second time. The fingerprint match must block it for everyone.
    assert.equal(await gp.claimItem(check, 2, FP0, DEV_B, 1), false,
      'paid item at a shifted index must not be claimable by another device');
    assert.equal(await gp.claimItem(check, 2, FP0, DEV_A, 1), false,
      'paid item at a shifted index must not be claimable by the payer either');
    assert.equal(await claimRow(check, 2), null, 'no claim row is created for a paid fingerprint');

    // A genuinely new item (a fingerprint never paid) at a free index is
    // unaffected by the tombstones.
    assert.equal(await gp.claimItem(check, 3, 'Gelato|1|900', DEV_B, 1), true,
      'unpaid fingerprints remain claimable');
  });

  it('R2-H1: identical lines — one paid, the unpaid twin stays claimable; all settled closes the gate', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    // Live bill: TWO identical Soup lines at indexes 0 and 1 — they
    // share one fingerprint, so the route passes liveFpCount = 2.
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_A, 2), true);
    const paymentId = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_A, [0], paymentId);
    assert.equal((await claimRow(check, 0))?.status, 'paid');

    // The first-cut fingerprint gate blocked this claim for everyone,
    // forever: the genuinely unpaid twin must stay claimable.
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_B, 2), true,
      'the unpaid identical line stays claimable after its twin is paid');
    // …while the paid line's own slot stays blocked by its tombstone,
    // even though an unpaid occurrence remains (per-index arbitration).
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_B, 2), false,
      'the paid line itself stays blocked at its own index');
    // Re-asserting the twin's live claim still works with a paid twin.
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_B, 2), true,
      'the twin holder can re-assert their live claim');

    // Once the twin is paid too, EVERY live occurrence is settled and
    // the gate closes at any index.
    const paymentId2 = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_B, [1], paymentId2);
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_A, 2), false,
      'all occurrences settled: index 0 blocked');
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_A, 2), false,
      'all occurrences settled: index 1 blocked');
  });

  it('R3-H1: tombstone on the SECOND identical line — a claim on the first stays allowed', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    // Mirror image of the R2-H1 case above: DEV_B claims and pays the
    // Soup at index 1 (the route passes liveFpCount = 2 for the two
    // identical live lines). The round-3 client bug had its server
    // analogue checked here: the tombstone sitting on the later twin
    // must not close the gate for the earlier one.
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_B, 2), true);
    const paymentId = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_B, [1], paymentId);
    assert.equal((await claimRow(check, 1))?.status, 'paid');

    // paidCount(1) < liveCount(2): the genuinely unpaid first twin is
    // claimable by another device.
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_A, 2), true,
      'a claim on the first identical line stays allowed when only the second is paid');
    // …while the paid line's own slot stays blocked by its tombstone.
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_A, 2), false,
      'the paid second line itself stays blocked at its own index');
  });

  it('R2-H1: the gate uses the live count the route passes (a shifted single occurrence stays blocked)', async () => {
    const check = randomUUID();
    assert.equal(await gp.claimItem(check, 0, FP0, DEV_A, 1), true);
    const paymentId = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_A, [0], paymentId);
    // The bill shifted: FP0 now sits at index 2 and is the ONLY live
    // occurrence of its fingerprint (the route passes liveFpCount = 1),
    // so paidCount(1) >= liveCount(1) and the shifted item stays blocked.
    assert.equal(await gp.claimItem(check, 2, FP0, DEV_B, 1), false,
      'a shifted paid item stays blocked when it is the only live occurrence');
    assert.equal(await claimRow(check, 2), null, 'no claim row is created for the settled fingerprint');
  });

  it('paid tombstone survives the 3-hour expiry sweep and stays listed', async () => {
    const check = randomUUID();
    // A paid row older than the live-claim expiry, inserted directly.
    await query(
      `INSERT INTO item_claims(id, check_id, item_index, item_fingerprint, device_id, claimed_at, status, payment_id)
       VALUES ($1,$2,0,$3,$4, now() - interval '4 hours', 'paid', $5)`,
      [randomUUID(), check, FP0, DEV_A, randomUUID()],
    );
    // Any claim attempt runs the expiry sweep for the check first.
    assert.equal(await gp.claimItem(check, 0, FP0, DEV_B, 1), false, 'expired-age paid item must still block another device');
    assert.ok(await claimRow(check, 0), 'paid tombstone must not be swept');
    const poll = await gp.listClaims(check, DEV_B);
    assert.equal(poll.find((c) => c.item_index === 0)?.status, 'paid', 'paid tombstone stays in the poll past 3 hours');
  });
});

// ---- FB2-A round 6 (A-R5 M1): the paid gate counts LIVE claims ------------
// The reviewer's truth table. The round-3 gate counted only PAID rows,
// so a tombstone sitting at an index that carries NO live occurrence
// of the fingerprint (the payment settled at an index the bill has
// since shrunk or shifted away from — here: paid at an out-of-range
// index) left every live line claimable on top of it. The gate now
// refuses when paidCount + (live claims on the fingerprint at OTHER
// indexes) >= liveCount, so paid + claimed can never exceed the live
// lines. Both tests FAIL against the pre-round gate (it admits the
// last claim and the payable total overshoots by one).
describe('FB2-A round 6 (A-R5 M1) — paid + claimed never exceeds the live lines', () => {
  before(async () => { await migrate(); });

  it('2 live lines, tombstone at out-of-range index 2: first twin claimable, second twin REFUSED (payable caps at 2, never 3)', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    // The prescribed arrangement: pay at an OUT-OF-RANGE index. The
    // live bill has two Soup lines (indexes 0 and 1, liveFpCount = 2);
    // the settled tombstone sits at index 2, on no live line.
    assert.equal(await gp.claimItem(check, 2, SOUP, DEV_A, 2), true);
    const paymentId = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_A, [2], paymentId);
    assert.equal((await claimRow(check, 2))?.status, 'paid');

    // First live twin: 1 paid + 0 claimed < 2 live — claimable.
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_B, 2), true,
      'the first live twin stays claimable (one payable occurrence remains)');
    // The holder re-asserting their OWN slot is not refused: their
    // slot is excluded from the elsewhere count (it adds no new
    // payable occurrence).
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_B, 2), true,
      'the holder re-asserting their own claim is not refused');
    // Second live twin: 1 paid + 1 claimed (at another index) >= 2
    // live — REFUSED. The pre-fix gate counted only the paid row
    // (1 < 2) and admitted this claim, reaching 1 paid + 2 claimed =
    // 3 payable on 2 live lines.
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_C, 2), false,
      'the second twin is refused: paid + claimed-elsewhere reaches the live count');
    assert.equal(await claimRow(check, 1), null, 'no claim row is created by the refused claim');
    // The payable total is exactly the live count: 1 paid + 1 claimed.
    const poll = await gp.listClaims(check, DEV_C);
    assert.equal(poll.filter((c) => c.item_fingerprint === SOUP).length, 2,
      'payable occurrences cap at the live line count');
  });

  it('3 live lines, tombstone at out-of-range index 5: two claims land, the third is REFUSED (payable caps at 3, never 4)', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    assert.equal(await gp.claimItem(check, 5, SOUP, DEV_A, 3), true);
    const paymentId = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_A, [5], paymentId);
    assert.equal((await claimRow(check, 5))?.status, 'paid');

    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_B, 3), true,
      'claim 1 lands: 1 paid + 0 claimed < 3 live');
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_C, 3), true,
      'claim 2 lands: 1 paid + 1 claimed < 3 live');
    assert.equal(await gp.claimItem(check, 2, SOUP, DEV_D, 3), false,
      'claim 3 refused: 1 paid + 2 claimed >= 3 live lines');
    assert.equal(await claimRow(check, 2), null, 'no claim row is created by the refused claim');
    const poll = await gp.listClaims(check, DEV_D);
    assert.equal(poll.filter((c) => c.item_fingerprint === SOUP).length, 3,
      'payable occurrences cap at the live line count');
  });
});

// ---- FB2-A round 7 (A-R6 L1): the gate is INSERT-FIRST, then recount -----
// Round 6's gate was check-then-insert: it ran its COUNT queries and
// only then inserted, with nothing serializing the two. Two devices
// claiming different twins in the same few milliseconds both read the
// pre-insert counts, both passed, both inserted — the round-4 M1
// overshoot reached by a race. Round 7 inserts first and recounts
// INCLUDING the just-inserted row; a claimant whose recount exceeds
// the live count deletes its own row and refuses. The race below is
// reproduced by starting both claimItem calls in the same tick: their
// awaited queries interleave statement-by-statement, which is exactly
// the interleaving the round-6 gate failed under (verified: against
// the round-6 gate both claims return true and payable reaches 3).
describe('FB2-A round 7 (A-R6 L1) — concurrent twin claims cannot overshoot', () => {
  before(async () => { await migrate(); });

  it('two devices claim the two live twins in the same tick: exactly one lands, payable caps at the live count', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    // The unplaced tombstone, as in round 6: DEV_A settled SOUP at
    // the out-of-range index 2 on a 2-line bill (liveFpCount = 2) —
    // one payable occurrence is already spent.
    assert.equal(await gp.claimItem(check, 2, SOUP, DEV_A, 2), true);
    const paymentId = await insertPayment(check);
    await gp.releaseClaimIndexes(check, DEV_A, [2], paymentId);
    assert.equal((await claimRow(check, 2))?.status, 'paid');

    // THE RACE: both guests tap their twin at the same moment, so
    // only ONE live occurrence remains for the two of them.
    const [b, c] = await Promise.all([
      gp.claimItem(check, 0, SOUP, DEV_B, 2),
      gp.claimItem(check, 1, SOUP, DEV_C, 2),
    ]);
    assert.notEqual(b, c, 'exactly one of the two racing claims lands');
    const rows = [await claimRow(check, 0), await claimRow(check, 1)];
    assert.equal(rows.filter((row) => row?.status === 'claimed').length, 1,
      'exactly one live claim row survives the race — the loser removed its own row');
    const poll = await gp.listClaims(check, DEV_B);
    assert.equal(poll.filter((x) => x.item_fingerprint === SOUP).length, 2,
      'payable occurrences (1 paid + 1 claimed) equal the live line count, never 3');
  });

  it('two devices claim two live twins in the same tick with NO tombstone: both land (the recount does not over-refuse)', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    const [b, c] = await Promise.all([
      gp.claimItem(check, 0, SOUP, DEV_B, 2),
      gp.claimItem(check, 1, SOUP, DEV_C, 2),
    ]);
    assert.equal(b, true, 'the first twin claim lands');
    assert.equal(c, true, 'the second twin claim lands — 0 paid + 2 claimed reaches but does not exceed 2 live lines');
    const poll = await gp.listClaims(check, DEV_B);
    assert.equal(poll.filter((x) => x.item_fingerprint === SOUP).length, 2,
      'both live occurrences are claimed');
  });

  // The A-R6 I2 corners, pinned. Both pass against the round-6 gate
  // too — they pin conservative behaviour that shipped untested,
  // and they pin that the insert-first recount preserves it.
  it('I2 corner: a stale same-fingerprint claim at a shifted index refuses a new claimant while one live occurrence remains', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    // DEV_A claimed SOUP at index 3 when the bill had it there; the
    // bill has since shrunk to ONE live Soup line. Until the next
    // poll's reconcileClaimIndexes re-anchors it, the stale claim
    // still speaks for the one live occurrence.
    assert.equal(await gp.claimItem(check, 3, SOUP, DEV_A, 1), true);
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_B, 1), false,
      'the one live occurrence is already spoken for by the stale claim');
    assert.equal(await claimRow(check, 0), null, 'the refused claim creates no row');
    assert.equal((await claimRow(check, 3))?.device_id, DEV_A,
      'the stale row itself is left standing for reconcile/expiry');
  });

  it('I2 corner: after a live-line shrink, the holder\u2019s own re-tap refuses — but the row stands', async () => {
    const check = randomUUID();
    const SOUP = 'Soup|1|1200';
    // Two live lines, both claimed.
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_A, 2), true);
    assert.equal(await gp.claimItem(check, 1, SOUP, DEV_B, 2), true);
    // The bill shrinks to ONE live Soup line (the route now passes
    // liveFpCount = 1): paid + claimed (2) exceeds the live count, so
    // even the holder's re-tap refuses — the refusal the round-6 gate
    // produced in this corner — but the re-tap removes nothing.
    assert.equal(await gp.claimItem(check, 0, SOUP, DEV_A, 1), false,
      'the holder re-tap refuses once paid + claimed exceeds the shrunken live count');
    assert.equal((await claimRow(check, 0))?.device_id, DEV_A,
      'the holder\u2019s row is left standing for reconcile/expiry');
  });
});
