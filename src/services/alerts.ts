// Service Recovery alerts (idea 1). Raised from the guest routes the moment a
// guest signals trouble — a 1-3 star rating or repeated waiter calls — so
// staff can fix the problem at the table before the guest leaves (and before
// a public review appears). One OPEN alert per (table, kind): while staff are
// already on it, further signals MERGE into the open alert instead of
// spamming duplicates (FPA-04 M1).
import { randomUUID } from 'node:crypto';
import { query } from '../db.js';

export type ServiceAlertKind = 'low_rating' | 'waiter_repeat' | 'external_refund';

/** What a raise did: a fresh alert was created, the signal merged into the
 * already-open alert for the table, or (race lost, nothing open to merge
 * into) the signal was dropped. Pre-FPA-04 this was a boolean
 * (true = created, false = duplicate dropped); every existing caller
 * ignores the value, so the richer result is backward compatible. */
export type RaiseServiceAlertResult = 'created' | 'merged' | 'dropped';

/**
 * FB2-C L1: the merge statement, shared by the primary merge and the
 * race-recovery merge. Three corrections over the original:
 *  - status='open' is re-checked IN the UPDATE: if staff resolved the
 *    alert between our SELECT and this write, the update lands on zero
 *    rows and the caller falls through to a fresh INSERT instead of
 *    reporting 'merged' while the signal vanishes into a resolved row.
 *  - rating keeps the WORST signal: a later 3★ must not soften an
 *    earlier 1★ that staff have not acted on yet. (Spelled as a CASE,
 *    not LEAST: Postgres's LEAST ignores NULL arguments but pg-mem's
 *    does not, and the CASE form is identical on both engines — a
 *    detail-less signal keeps the stored rating, like the old
 *    COALESCE, and a first rating fills an empty one.)
 *  - created_at is NOT bumped: it is the alert's true age — staff
 *    triage "how long has this table been waiting" from it, and the
 *    merge used to erase that by masquerading as a fresh alert.
 */
const WORST_RATING = `CASE WHEN $1 IS NULL THEN rating WHEN rating IS NULL OR $1 < rating THEN $1 ELSE rating END`;
const MERGE_SQL = `
  UPDATE service_alerts
     SET rating = ${WORST_RATING},
         comment = COALESCE($2, comment),
         check_id = COALESCE($3, check_id)
   WHERE id = $4 AND status = 'open'`;
const MERGE_BY_TABLE_SQL = `
  UPDATE service_alerts
     SET rating = ${WORST_RATING},
         comment = COALESCE($2, comment),
         check_id = COALESCE($3, check_id)
   WHERE table_id = $4 AND kind = $5 AND status = 'open'`;

export async function raiseServiceAlert(a: {
  locationId: string;
  tableId: string | null;
  checkId?: string | null;
  kind: ServiceAlertKind;
  rating?: number | null;
  comment?: string | null;
}): Promise<RaiseServiceAlertResult> {
  if (a.tableId) {
    const open = await query<{ id: string }>(
      `SELECT id FROM service_alerts WHERE table_id = $1 AND kind = $2 AND status = 'open' LIMIT 1`,
      [a.tableId, a.kind],
    );
    if ((open.rowCount ?? 0) > 0) {
      // FPA-04 M1: MERGE, never drop. The old code returned false here and
      // the new signal vanished — and since nothing auto-resolved open
      // alerts, one forgotten alert silenced Service Recovery for that
      // table forever. The schema (migration 014) has no updated_at or
      // signal-count column, so the merge refreshes the detail fields to
      // the latest signal (COALESCE keeps the old value when the new
      // signal carries none; rating keeps the worst — see MERGE_SQL).
      // FB2-C L1: if the guarded update lands on zero rows the alert was
      // resolved in the SELECT→UPDATE window — fall through to the
      // INSERT below so the signal opens a fresh alert.
      const merged = await query(MERGE_SQL, [a.rating ?? null, a.comment ?? null, a.checkId ?? null, open.rows[0].id]);
      if ((merged.rowCount ?? 0) > 0) return 'merged';
    }
  }
  // uq_alert_open (migration 020) makes the dedupe structural; ON CONFLICT
  // DO NOTHING closes the race between the SELECT above and the INSERT
  // (two simultaneous signals for one table must not 500 the guest route).
  const ins = await query(
    `INSERT INTO service_alerts(id, location_id, table_id, check_id, kind, rating, comment)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [randomUUID(), a.locationId, a.tableId, a.checkId ?? null, a.kind, a.rating ?? null, a.comment ?? null],
  );
  // pg-mem reports rowCount 1 even for a skipped insert (see AGENTS.md);
  // on real Postgres rowCount is exact. A 0 here means the race was lost:
  // another signal opened the alert first, so merge into it instead of
  // dropping this signal (FPA-04 M1).
  if ((ins.rowCount ?? 1) > 0) return 'created';
  if (a.tableId) {
    const upd = await query(MERGE_BY_TABLE_SQL, [a.rating ?? null, a.comment ?? null, a.checkId ?? null, a.tableId, a.kind]);
    if ((upd.rowCount ?? 0) > 0) return 'merged';
  }
  return 'dropped';
}
