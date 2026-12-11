// Group Pay (idea 2): server-side item claims. Each guest phone has a stable
// random device id; claiming a bill item records (check, item_index) for that
// device. The claim list rides along with the bill poll, so every phone at
// the table sees live who is covering what — and the UNIQUE(check_id,
// item_index) constraint means an item can never be claimed (and thus paid)
// by two people. Claims are coordination only: money still flows through the
// guarded pay path, and a successful payment releases the payer's claims.
// FPA-06 M1: a claim whose item was actually PAID is not released — it is
// kept as a 'paid' tombstone (status/payment_id, migration 036), so the
// UNIQUE constraint keeps blocking every other device and the settled item
// can never be claimed (or item-paid) a second time.
import { randomUUID } from 'node:crypto';
import { query } from '../db.js';

/** Claim an item for a device. Returns true when the device holds the claim
 *  afterwards (fresh claim, or it already held it); false when another
 *  device holds it, or when the fingerprint's payable occurrences (paid
 *  tombstones + live claims) have reached the live line count.
 *
 *  `liveFingerprintCount` is how many lines on the LIVE bill carry this
 *  fingerprint (the claims route computes it — it already validates the
 *  fingerprint against the live item at `itemIndex`). It makes the paid
 *  gate below count-aware (FB2 round 3, R2-H1). FB2-A round 7 (A-R6
 *  I1): the parameter is REQUIRED. It used to default to 1 for callers
 *  that did not know the live bill — safe while the gate counted only
 *  paid rows, but once the round-6 gate started counting live claims
 *  too, the default refused every second same-fingerprint claim even
 *  with nothing paid. The only production caller (the claims route in
 *  customer.ts) always computed the real count; making the parameter
 *  required means a future caller cannot silently reintroduce the
 *  undercount — the compiler refuses the call instead. */
export async function claimItem(
  checkId: string, itemIndex: number, fingerprint: string, deviceId: string,
  liveFingerprintCount: number,
): Promise<boolean> {
  // v0.8.5 (F4-13): claims expire — a guest who leaves must not hold items
  // hostage for the next party on the same still-open check.
  // FPA-06 M1: 'paid' tombstones never expire — expiring one would make a
  // settled item claimable again on a still-open check.
  await query(
    `DELETE FROM item_claims WHERE check_id = $1 AND status = 'claimed' AND claimed_at <= now() - interval '3 hours'`,
    [checkId],
  );
  // FB2 correction (FPA-06 M1 / A-M2): tombstones are keyed by item_index,
  // but indexes are not stable — voiding or comping an earlier line item
  // shifts every later item down, so the PAID item can arrive at a NEW
  // index with no tombstone on it. A paid FINGERPRINT is therefore
  // unclaimable at any index once EVERY live occurrence of it is settled.
  //
  // FB2 round 3 (R2-H1): the first cut blocked on ANY paid row with this
  // fingerprint — but a fingerprint is name|qty|amount_cents, so two
  // separate lines of the same dish share one. Paying line 0 then made
  // the genuinely unpaid line 1 unclaimable for everyone, forever. The
  // gate is now count-aware: it refuses only when the number of paid
  // tombstones with this fingerprint reaches the number of live bill
  // lines carrying it (paidCount >= liveCount). Identical lines are
  // fungible — same name, quantity and price — so while an unpaid
  // occurrence remains, the per-index arbitration below (the tombstone
  // keeps its own slot; the UNIQUE constraint keeps one holder per
  // index) is what decides, and the total claimable+payable occurrences
  // of the fingerprint can never exceed the live lines.
  // FB2-A round 6 (A-R5 M1): the gate the round-3 code ran here
  // counted only PAID rows — it never counted LIVE claims. A paid
  // tombstone sitting at an index that carries no live occurrence of
  // the fingerprint (the payment settled at an index the bill has
  // since shrunk or shifted away from) left every live line claimable
  // on top of it: 2 live lines could reach 1 paid + 2 claimed = 3
  // payable, 3 live lines 4. Round 6 counted both kinds of payable
  // occurrence (paid tombstones + live claims at other indexes)
  // against the live occurrence count.
  //
  // FB2-A round 7 (A-R6 L1): that round-6 gate was CHECK-THEN-INSERT —
  // it ran its counts and only then inserted, with nothing serializing
  // the two. Two devices claiming different twins in the same few
  // milliseconds both read the pre-insert counts, both passed, both
  // inserted, and the payable total overshot by one: the exact
  // round-4 M1 state, reached by a race. The order is now INSERT
  // FIRST, THEN RECOUNT. The insert below arbitrates this slot (the
  // UNIQUE constraint); the recount then totals the fingerprint's
  // payable occurrences — paid tombstones + live claims, INCLUDING
  // the row just inserted — and if the total exceeds the live count
  // the claimant removes its OWN row and refuses. Two racing
  // claimants cannot both survive: each recount is ordered after its
  // own insert, so the later recount counts both rows and at least
  // one claimant removes itself. (The recount for an inserted row
  // rides in the SAME statement as the removal — one snapshot — so
  // the count and the delete cannot be split by a third claim
  // landing in between.)
  const liveCount = liveFingerprintCount;
  // Recount after inserting a row THIS call created: a single
  // conditional DELETE whose WHERE recounts paid + claimed for the
  // fingerprint (own row included) and removes the row only when the
  // total exceeds the live count. Returns true when the row stands.
  const recountOrRemove = async (ownId: string): Promise<boolean> => {
    const del = await query<{ id: string }>(
      `DELETE FROM item_claims
       WHERE id = $1
         AND (SELECT COUNT(*) FROM item_claims WHERE check_id = $2 AND status = 'paid' AND item_fingerprint = $3)
           + (SELECT COUNT(*) FROM item_claims WHERE check_id = $2 AND status = 'claimed' AND item_fingerprint = $3) > $4
       RETURNING id`,
      [ownId, checkId, fingerprint, liveCount],
    );
    return del.rows.length === 0;
  };
  // Recount for a row this call did NOT insert (a holder re-tap, or
  // the stale-replacement race tail below): the same total, read-only.
  // An overshoot refuses the claim but never deletes a row this call
  // did not create.
  const recountOnly = async (): Promise<boolean> => {
    const c = await query<{ n: number | string }>(
      `SELECT (SELECT COUNT(*) FROM item_claims WHERE check_id = $1 AND status = 'paid' AND item_fingerprint = $2)
            + (SELECT COUNT(*) FROM item_claims WHERE check_id = $1 AND status = 'claimed' AND item_fingerprint = $2) AS n`,
      [checkId, fingerprint],
    );
    return Number(c.rows[0]?.n ?? 0) <= liveCount;
  };
  const id = randomUUID();
  const r = await query(
    `INSERT INTO item_claims(id, check_id, item_index, item_fingerprint, device_id)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (check_id, item_index) DO NOTHING
     RETURNING id`,
    [id, checkId, itemIndex, fingerprint, deviceId],
  );
  // The insert created the claim only when the returned row is OURS. (pg-mem
  // quirk: on conflict it returns the pre-existing row, where real Postgres
  // returns no rows — comparing ids is correct on both.)
  if (r.rows.length > 0 && r.rows[0].id === id) return recountOrRemove(id);
  const existing = await query<{ device_id: string; item_fingerprint: string; status: string }>(
    `SELECT device_id, item_fingerprint, status FROM item_claims WHERE check_id = $1 AND item_index = $2`,
    [checkId, itemIndex],
  );
  const holder = existing.rows[0];
  if (!holder) return false;
  // FPA-06 M1: a 'paid' row is settled — it is never replaced (not even by
  // the stale-fingerprint path below: the bill shifting under a PAID item
  // must not resurrect it as claimable) and never claimed by another
  // device. FB2 correction (A-H2): it is not "held" by the paying device
  // either — claimItem returns false for ANY paid row, so a re-tap on a
  // settled item can never look like a successful claim (the guest page
  // renders paid rows as settled, never as selected).
  if (holder.status === 'paid') return false;
  // v0.10.3 (C3-4-3): the caller validated `fingerprint` against the LIVE
  // bill item at this index. A stored claim naming a DIFFERENT fingerprint
  // is stale — the bill changed under it (an item was added/removed at the
  // POS and indexes shifted), so it must not block this slot until expiry.
  // Replace it with the fresh claim.
  if (holder.item_fingerprint !== fingerprint) {
    await query(
      `DELETE FROM item_claims WHERE check_id = $1 AND item_index = $2 AND item_fingerprint = $3`,
      [checkId, itemIndex, holder.item_fingerprint],
    );
    const retryId = randomUUID();
    const retry = await query(
      `INSERT INTO item_claims(id, check_id, item_index, item_fingerprint, device_id)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (check_id, item_index) DO NOTHING
       RETURNING id`,
      [retryId, checkId, itemIndex, fingerprint, deviceId],
    );
    if (retry.rows.length > 0 && retry.rows[0].id === retryId) return recountOrRemove(retryId);
    const now = await query<{ device_id: string }>(
      `SELECT device_id FROM item_claims WHERE check_id = $1 AND item_index = $2`,
      [checkId, itemIndex],
    );
    if (now.rows[0]?.device_id !== deviceId) return false;
    // The slot is ours but this call inserted no row (a racing call
    // from this same device won the retry): refuse on overshoot, but
    // remove nothing — the row is the other call's to arbitrate.
    return recountOnly();
  }
  if (holder.device_id !== deviceId) return false;
  // Holder re-tap (round 7, A-R6 L1/I2): the round-6 gate excluded
  // this slot from its count, so a re-tap could never refuse itself;
  // the insert-first recount includes every row, this one too. A
  // re-tap therefore refuses when paid + claimed already exceeds the
  // live count (the post-shrink corner: the bill lost a line after
  // the claims landed) — the same refusal the round-6 gate produced
  // there — but the holder's row itself is left standing: this call
  // created nothing, so it removes nothing, and reconcile / expiry
  // remain the cleanup for a shrunken bill.
  return recountOnly();
}

/** Release one item, only if this device holds it.
 *  FPA-06 M1: a 'paid' tombstone cannot be unclaimed — that would make a
 *  settled item claimable (and payable) again. */
export async function unclaimItem(checkId: string, itemIndex: number, deviceId: string): Promise<void> {
  await query(
    `DELETE FROM item_claims WHERE check_id = $1 AND item_index = $2 AND device_id = $3 AND status = 'claimed'`,
    [checkId, itemIndex, deviceId],
  );
}

/** Release everything a device claimed on a check (after it paid).
 *  FPA-06 M1: only live 'claimed' rows are released; 'paid' tombstones are
 *  kept so settled items stay blocked. */
export async function releaseClaims(checkId: string, deviceId: string): Promise<void> {
  await query(
    `DELETE FROM item_claims WHERE check_id = $1 AND device_id = $2 AND status = 'claimed'`,
    [checkId, deviceId],
  );
}

/** Item indexes a device currently claims (live, unpaid) on a check.
 *  FPA-06 M1: 'paid' indexes are excluded — they are settled, so they must
 *  not count toward the per-device claim cap, nor be snapshotted as the
 *  items a later items-mode payment is paying for a second time. */
export async function listDeviceClaimIndexes(checkId: string, deviceId: string): Promise<number[]> {
  const r = await query<{ item_index: number }>(
    `SELECT item_index FROM item_claims WHERE check_id = $1 AND device_id = $2 AND status = 'claimed'`,
    [checkId, deviceId],
  );
  return r.rows.map((row) => row.item_index);
}

/** v0.8.5 (F4-13): release ONLY the claims that were actually paid for —
 *  the blanket releaseClaims() also dropped claims for items the payer
 *  selected but did not pay for in this payment.
 *
 *  FPA-06 M1: "release" no longer means DELETE for the paid indexes. The
 *  old DELETE removed the only record that the item was settled, so the
 *  item reappeared as unclaimed and could be claimed — and item-paid — a
 *  second time. Now:
 *    - indexes actually PAID in this payment become tombstones:
 *      status='paid' + payment_id set, row KEPT, so the
 *      UNIQUE(check_id, item_index) constraint keeps blocking every other
 *      device. An already-'paid' row is left untouched (its first,
 *      definitive payment_id is never overwritten by a later call).
 *    - the payer's OTHER live claims (indexes NOT paid in this payment)
 *      are KEPT, exactly as F4-13 established: they were selected but
 *      not paid for, so they stay claimed for a later payment. (The FB2
 *      first cut re-added the pre-F4-13 blanket release here; the FB2
 *      correction round removes it again — A-M1.)
 *  `paymentId` is the payments.id (TEXT) of the settling payment. The pay
 *  route calls this with its established 3-argument shape, so when it is
 *  omitted the id is resolved here from the check's latest settled
 *  (AUTHORIZED/COMPLETED) payment row — the row payCheck just settled. */
export async function releaseClaimIndexes(
  checkId: string, deviceId: string, indexes: number[], paymentId?: string,
): Promise<void> {
  if (indexes.length === 0) return;
  let pid: string | null = paymentId ?? null;
  if (!pid) {
    const latest = await query<{ id: string }>(
      `SELECT id FROM payments WHERE check_id = $1 AND status IN ('AUTHORIZED', 'COMPLETED')
       ORDER BY created_at DESC LIMIT 1`,
      [checkId],
    ).catch(() => null);
    pid = latest?.rows[0]?.id ?? null;
  }
  // Per-index updates instead of `item_index = ANY($n)`: pg-mem infers the
  // bound array as text[] and refuses the int comparison (the old DELETE's
  // ANY form was never exercised under pg-mem). Claim counts are capped at
  // 20 per device, so the loop is bounded.
  for (const itemIndex of indexes) {
    await query(
      `UPDATE item_claims SET status = 'paid', payment_id = $3
       WHERE check_id = $1 AND device_id = $2 AND status = 'claimed' AND item_index = $4`,
      [checkId, deviceId, pid, itemIndex],
    );
  }
  // FB2 correction (A-M1): NOTHING else is deleted here. The payer's
  // remaining live claims were not paid in this payment, and F4-13's
  // whole point was that they survive it — the blanket release that
  // briefly returned in FB2 let another device take an item the payer
  // had claimed (but not yet paid for) while their payment was settling.
}

/** Release every claim on a check (the whole bill was paid).
 *  FPA-06 M1: this stays a full delete — it only runs when the WHOLE bill
 *  was paid, so the check itself is settled and no item on it can be
 *  claimed or paid again regardless of claim rows. */
export async function releaseAllClaims(checkId: string): Promise<void> {
  await query(`DELETE FROM item_claims WHERE check_id = $1`, [checkId]);
}

/**
 * Claims for the bill poll. v0.6.5 (C-12): raw device_id is personal data and
 * left the API on every poll — other guests learned each other's device ids.
 * Callers pass their own device id and get back only a `mine` flag.
 */
export async function listClaims(checkId: string, forDeviceId?: string) {
  // FPA-06 M1: 'paid' tombstones are listed too (a settled item must read
  // as claimed/settled on every phone, never as available) and they do not
  // fall out of the poll at the 3-hour live-claim expiry. The row shape
  // stays compatible with existing readers: same fields as before, plus
  // the additive `status`. payment_id is deliberately NOT exposed here —
  // like device_id (C-12), it is not other guests' business.
  const r = await query<{ item_index: number; item_fingerprint: string; device_id: string; claimed_at: string; status: string }>(
    `SELECT item_index, item_fingerprint, device_id, claimed_at, status FROM item_claims
     WHERE check_id = $1 AND (status = 'paid' OR claimed_at > now() - interval '3 hours') ORDER BY claimed_at`,
    [checkId],
  );
  return r.rows.map((row) => ({
    item_index: row.item_index,
    item_fingerprint: row.item_fingerprint,
    claimed_at: row.claimed_at,
    status: row.status,
    // FB2 round 3 (R2-M1): a 'paid' row is NEVER `mine`. The first line
    // of defence against re-selecting a settled item used to live only
    // in the newest client (applyCheckClaims skips paid rows) — a guest
    // tab still running an older cached app.js mirrors `mine` rows into
    // its selection verbatim, so the payer's own paid item came back
    // selected and was charged a second time. The server now withholds
    // the flag for paid rows, so EVERY client vintage treats a settled
    // item as settled.
    mine: row.status !== 'paid' && !!forDeviceId && row.device_id === forDeviceId,
  }));
}
