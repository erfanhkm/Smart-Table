// Floor helpers shared by the staff API and the dashboard.
// Written with plain, portable SQL (no correlated subqueries) so the same code
// runs on real Postgres and on the pg-mem in-memory DB used by tests.
// Both readers REQUIRE a location_id: there is no "all locations" fallback.
import { query } from '../db.js';

// FPA-06 M3 / FPA-07 M1: a waiter call nobody acknowledged within 4 hours is
// stale — the guest has left or been served in person. One shared constant:
// the floor view (floor.ts) and the device state poll (device.ts) MUST agree
// on when a call stops counting as pending.
export const WAITER_CALL_MAX_AGE_MS = 4 * 60 * 60 * 1000;

/** Epoch ms for a timestamptz value, which arrives as a Date from pg and as
 *  a string from pg-mem depending on the driver path (FPA-03 M2). */
export function timeMs(v: string | Date): number {
  return v instanceof Date ? v.getTime() : new Date(v).getTime();
}

export interface OpenCheckView {
  ref: string; // external_check_ref (POS order id) of this open check
  check_id: string;
  total_cents: number; // the check's bill total
  paid_cents: number; // settled payments toward this check (SUM of amount_cents, same convention as TableView.paid_cents)
}

export interface TableView {
  id: string;
  name: string;
  state: string;
  location_id: string;
  open_order_id: string | null;
  paid_cents: number;
  // FPA-06 M2: EVERY open check on the table, newest first — paid_cents above
  // sums all of them, so a single-check view disagreed with the money.
  open_checks: OpenCheckView[];
  open_check_count: number;
}

function requireLocation(locationId: unknown, fn: string): string {
  if (typeof locationId !== 'string' || locationId.length === 0) {
    throw new Error(`${fn} requires a location_id`);
  }
  return locationId;
}

export async function getTables(locationId: string): Promise<TableView[]> {
  const loc = requireLocation(locationId, 'getTables');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  // v0.6.5 (C-2): qr_token is the table's guest credential — it is NOT part
  // of list views anymore. Printing uses GET /api/tables/:id/qr (scoped),
  // rotation returns the new token once. A list response must never carry
  // every table's credential.
  const tables = await query<any>(
    `SELECT t.id, t.name, t.state, t.location_id FROM tables t
     WHERE t.location_id = $1
     ORDER BY t.name`,
    [loc],
  );
  const ids = new Set(tables.rows.map((r) => r.id));

  // G-1: both reads are scoped IN SQL to this location's tables (via the
  // table join, so legacy checks whose location_id is still NULL are not
  // lost). The old code loaded EVERY tenant's open checks + payments and
  // filtered in memory — a cross-tenant data sweep on every floor poll.
  // FPA-06 M2: the checks read now carries id + total_cents so the full
  // per-table open-check list can be returned, not just the newest ref.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const checks = await query<any>(
    `SELECT c.id, c.table_id, c.external_check_ref, c.total_cents, c.created_at
     FROM checks c JOIN tables t ON t.id = c.table_id
     WHERE c.state = 'OPEN' AND t.location_id = $1 ORDER BY c.created_at DESC`,
    [loc],
  );
  // FPA-06 M2: payments are grouped per CHECK (was: per table only) so each
  // open check's paid_cents is exact; the per-table paid_cents below is the
  // sum over the same rows, so drawer and floor can no longer disagree.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const paid = await query<any>(
    `SELECT c.table_id, p.check_id, SUM(p.amount_cents) AS paid_cents
     FROM payments p JOIN checks c ON c.id = p.check_id
     JOIN tables t ON t.id = c.table_id
     WHERE c.state = 'OPEN' AND t.location_id = $1 AND p.status IN ('AUTHORIZED','COMPLETED')
     GROUP BY c.table_id, p.check_id`,
    [loc],
  );

  const paidByCheck = new Map<string, number>();
  const paidByTable = new Map<string, number>();
  for (const p of paid.rows) {
    if (!ids.has(p.table_id)) continue;
    const cents = Number(p.paid_cents);
    paidByCheck.set(p.check_id, cents);
    paidByTable.set(p.table_id, (paidByTable.get(p.table_id) ?? 0) + cents);
  }
  // Checks arrive newest-first (ORDER BY created_at DESC): the first entry
  // per table is the newest check, whose ref stays open_order_id — the
  // staff dashboard drawer depends on that field (FPA-06 M2).
  const openByTable = new Map<string, OpenCheckView[]>();
  for (const c of checks.rows) {
    if (!ids.has(c.table_id)) continue;
    const list = openByTable.get(c.table_id) ?? [];
    list.push({
      ref: c.external_check_ref,
      check_id: c.id,
      total_cents: Number(c.total_cents ?? 0),
      paid_cents: paidByCheck.get(c.id) ?? 0,
    });
    openByTable.set(c.table_id, list);
  }
  return tables.rows.map((t) => {
    const openChecks = openByTable.get(t.id) ?? [];
    return {
      id: t.id,
      name: t.name,
      state: t.state,
      location_id: t.location_id,
      open_order_id: openChecks[0]?.ref ?? null,
      paid_cents: paidByTable.get(t.id) ?? 0,
      open_checks: openChecks,
      open_check_count: openChecks.length,
    };
  });
}

export interface WaiterCall {
  id: string;
  table_id: string;
  table_name: string;
  created_at: string;
}

/** Waiter calls at one location with no later acknowledgement. */
export async function getOpenWaiterCalls(locationId: string, limit = 20): Promise<WaiterCall[]> {
  const loc = requireLocation(locationId, 'getOpenWaiterCalls');
  // FPA-06 M3: both reads are time-bounded. Unacknowledged calls older than
  // WAITER_CALL_MAX_AGE_MS (4h) are expired — they no longer count as open —
  // and acks only matter inside the same window (an ack can only answer a
  // call inside it). The old code loaded EVERY waiter_ack ever and filtered
  // with a nested .some() scan, O(calls x acks) on every floor poll.
  const cutoff = new Date(Date.now() - WAITER_CALL_MAX_AGE_MS);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const calls = await query<any>(
    `SELECT e.id, e.table_id, t.name AS table_name, e.created_at
     FROM events e JOIN tables t ON t.id = e.table_id
     WHERE e.type = 'call_waiter' AND t.location_id = $1 AND e.created_at >= $2
     ORDER BY e.created_at DESC LIMIT 100`,
    [loc, cutoff],
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const acks = await query<any>(
    `SELECT e.table_id, e.created_at
     FROM events e JOIN tables t ON t.id = e.table_id
     WHERE e.type = 'waiter_ack' AND t.location_id = $1 AND e.created_at >= $2
     ORDER BY e.created_at DESC LIMIT 1000`,
    [loc, cutoff],
  );
  // FB2 correction (B-L4): DESC, so the LIMIT keeps the NEWEST 1000 acks.
  // Ascending order dropped the newest acks on overflow — exactly the
  // ones that answer live calls — and stale calls then read as
  // unacknowledged. (The per-table lists are re-sorted ascending below
  // before the binary search, so the query order is free to change.)
  // Match via a Map keyed by table: each table's ack times sorted once,
  // then a binary search per call instead of a nested scan.
  const ackTimesByTable = new Map<string, number[]>();
  for (const a of acks.rows) {
    const list = ackTimesByTable.get(a.table_id) ?? [];
    list.push(timeMs(a.created_at));
    ackTimesByTable.set(a.table_id, list);
  }
  for (const list of ackTimesByTable.values()) list.sort((x, y) => x - y);
  const hasLaterAck = (tableId: string, callMs: number): boolean => {
    const list = ackTimesByTable.get(tableId);
    if (!list) return false;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid] <= callMs) lo = mid + 1;
      else hi = mid;
    }
    return lo < list.length;
  };
  return calls.rows.filter((c) => !hasLaterAck(c.table_id, timeMs(c.created_at))).slice(0, limit);
}
