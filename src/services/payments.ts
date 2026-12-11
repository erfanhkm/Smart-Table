// Payment orchestration: split-bill logic, concurrency guard, idempotency.
//
// v0.3 multi-POS: payCheck() resolves the check's location -> pos_type ->
// adapter + per-merchant token (see src/services/pos/context.ts). A Square
// location only ever talks to Square; a Clover location only to Clover.
//
// Flow of payCheck():
//  A) (autocommit, BEFORE the main transaction) reserve the client-supplied
//     idempotency_key by inserting a PENDING payments row, insert-or-return-existing:
//       - key already finished (AUTHORIZED/COMPLETED) -> return the stored result, NO charge;
//       - key FAILED                                   -> 409, use a new key;
//       - key still PENDING (earlier attempt died / outcome unknown) -> resume with the
//         SAME key, which is also the POS idempotency key, so the POS will not charge twice.
//  B) transaction with a row lock on the check: validate against the LIVE POS remaining
//     (tenders are the source of truth), record the payment through the location's
//     adapter, record the result on the payments row.
//
// Card payments (source.kind === 'card') are only implemented for Square
// (Web Payments SDK nonce). Other POS return a clear 400.
// EXTERNAL (cash / outside rails) goes through adapter.recordExternalPayment()
// for every POS and is reachable from the staff-only endpoint.
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { forUpdate, query, withTx, type QueryResult } from '../db.js';
import {
  createPayment, orderRemaining, payOrder, retrieveOrder, SquareError, squareErrorCode,
} from '../square.js';
import { getCheckPos, TENDER_BLIND_POS } from './pos/context.js';
import { config } from '../config.js';
import { effectivePlan, ensureBillingAccount, feeFor, recordFee } from './billing.js';
import { badRequest, conflict, httpError, isClientError } from '../http.js';

export type SplitMode = 'full' | 'equal' | 'items' | 'custom';
const SPLIT_MODES: readonly SplitMode[] = ['full', 'equal', 'items', 'custom'];

export const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Square Web Payments SDK card tokens look like `cnon:...` (sandbox test token: `cnon:card-nonce-ok`).
 * This is an allow-list on purpose: it makes 'EXTERNAL', 'CASH' and stored-card ids unreachable from the guest endpoint.
 */
export const CARD_NONCE_RE = /^cnon:[A-Za-z0-9_-]{1,200}$/;

export type PaymentSource =
  | { kind: 'card'; nonce: string } // guest path: Square Web Payments SDK token (Square locations only)
  | { kind: 'external'; label: string }; // staff path: cash / other rails recorded as external

export interface PayCheckInput {
  /** POS-native check reference (Square order id, Clover order id, Shopify draft id, Helcim invoice id). */
  checkRef: string;
  /**
   * Internal checks.id. REQUIRED since v0.7.3 (F1-5): the caller must
   * already have resolved and authorized the check (guest table-token
   * binding, staff location scoping). The old bare-ref fallback resolved
   * `external_check_ref = $1 OR square_order_id = $1` with rows[0] and no
   * location filter — external refs are only unique per location, never
   * globally, so that path could charge the wrong tenant's check.
   */
  checkId: string;
  mode: SplitMode;
  amountCents?: number;
  tipCents?: number;
  idempotencyKey: string;
  source: PaymentSource;
  payerLabel?: string;
  /** D-11: the guest's IP (from the HTTP request) for POS fraud APIs. */
  clientIp?: string;
  /** F6-6: who recorded an outside-rail payment (portal user id or
   * 'staff-token'). Written INSIDE the Phase A reservation insert so the
   * actor is atomic with the payment row and immutable on replay — the
   * old post-hoc UPDATE could be lost or overwritten. */
  recordedBy?: string;
}

export interface PayCheckResult {
  paymentId: string;
  remainingCents: number;
  checkState: 'OPEN' | 'COMPLETED';
  currency: string;
  /** true when this response is the stored result of an earlier request with the same idempotency_key (nothing was charged now). */
  replayed: boolean;
  /** FPA-10 M2: true when the charge LANDED at the POS but the settle
   * bookkeeping failed afterwards — the payment id is still returned
   * (standing law: never throw after a charge has landed) and the row
   * stays PENDING with its tender ref for reconcile to finish. */
  needsReconciliation?: boolean;
}

// FPA-11 M2: reconcile.ts imports the SAME PayOrder completion the live
// path uses, via this re-export. payments.ts does not import
// reconcile.ts, so there is no import cycle.
export { payOrder };

interface PaymentRow {
  id: string;
  check_id: string;
  square_payment_id: string | null;
  external_payment_ref: string | null;
  amount_cents: number;
  tip_cents: number;
  split_mode: string | null;
  status: string;
  idempotency_key: string;
  remaining_after_cents: number | null;
  check_state: string | null;
  currency: string | null;
  pos_tender_ref: string | null;
  /** F1-2: set in autocommit immediately BEFORE the POS charge call. */
  charge_started_at: string | null;
}

// FPA-10 M3: dedicated durable-write pool. markChargeStarted /
// persistDurable issue autocommit writes while the main transaction
// holds a connection from the single global pool (max 10 in db.ts) —
// two connections per in-flight payment saturated that pool, which is
// exactly when the F1-2 crash-window marker went missing (C3-1-3).
// These writes get their OWN small pool (max 2, same connection string
// and session timeouts as db.ts builds its pool with) so they never
// compete with transaction connections. Under pg-mem there is no real
// server to pool against, so fall back to db.ts's query() (tests).
let durablePool: Pool | null = null;
function getDurablePool(): Pool {
  if (!durablePool) {
    durablePool = new Pool({
      connectionString: config.databaseUrl,
      max: 2,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      options: '-c statement_timeout=15000 -c lock_timeout=10000 -c idle_in_transaction_session_timeout=60000',
    });
    durablePool.on('error', (err) => {
      console.error('[payments] idle durable-pool client error (client discarded):', err);
    });
  }
  return durablePool;
}

// FB2-C M5: pool-factory injection seam for tests. The old FPA-10 M3
// proof was a source-text pin (the D1 disease) because the durable pool
// was constructed privately here and, under pg-mem, never used at all.
// Tests can now inject a recording pool and PROVE behaviourally that
// the durable writes route through it. Production code never calls
// this; passing null restores the default behaviour.
let durablePoolOverride: Pool | null = null;
export function __setDurablePoolForTests(pool: Pool | null): void {
  durablePoolOverride = pool;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function durableQuery<T = any>(text: string, params?: unknown[]): Promise<QueryResult<T>> {
  if (durablePoolOverride) {
    const res = await durablePoolOverride.query(text, params as unknown[]);
    return { rows: res.rows as T[], rowCount: res.rowCount ?? 0 };
  }
  if (config.usePgMem) return query<T>(text, params);
  const res = await getDurablePool().query(text, params as unknown[]);
  return { rows: res.rows as T[], rowCount: res.rowCount ?? 0 };
}

const TIP_MSG = 'tip_cents must be an integer between 0 and the amount being paid';

/** Shared body validation for the guest pay and the staff record-external-payment endpoints. */
export function parsePaymentBody(body: unknown): {
  mode: SplitMode;
  amountCents?: number;
  tipCents: number;
  idempotencyKey: string;
  payerLabel?: string;
} {
  if (body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body))) {
    throw badRequest('request body must be a JSON object');
  }
  const b = (body ?? {}) as Record<string, unknown>;

  const mode = b.mode;
  if (typeof mode !== 'string' || !SPLIT_MODES.includes(mode as SplitMode)) {
    throw badRequest('mode must be one of: full | equal | items | custom');
  }

  let amountCents: number | undefined;
  if (b.amount_cents !== undefined && b.amount_cents !== null) {
    if (typeof b.amount_cents !== 'number' || !Number.isSafeInteger(b.amount_cents) || b.amount_cents <= 0) {
      throw badRequest('amount_cents must be a positive integer');
    }
    amountCents = b.amount_cents;
  }

  let tipCents = 0;
  if (b.tip_cents !== undefined && b.tip_cents !== null) {
    if (typeof b.tip_cents !== 'number' || !Number.isSafeInteger(b.tip_cents) || b.tip_cents < 0) {
      throw badRequest(TIP_MSG);
    }
    tipCents = b.tip_cents;
  }
  if (amountCents !== undefined && tipCents > amountCents) throw badRequest(TIP_MSG);

  const key = b.idempotency_key;
  if (typeof key !== 'string' || !UUID_V4_RE.test(key)) {
    throw badRequest('idempotency_key is required and must be a UUID v4');
  }

  let payerLabel: string | undefined;
  if (b.payer_label !== undefined && b.payer_label !== null) {
    if (typeof b.payer_label !== 'string' || b.payer_label.length > 64) {
      throw badRequest('payer_label must be a string of at most 64 characters');
    }
    payerLabel = b.payer_label.trim() || undefined;
  }

  return { mode: mode as SplitMode, amountCents, tipCents, idempotencyKey: key.toLowerCase(), payerLabel };
}

function assertSameRequest(
  row: PaymentRow,
  exp: { checkId: string; mode: SplitMode; amountCents?: number; tipCents: number },
): void {
  // F1-16: an omitted amount only matches a first attempt that also had
  // none (a stored 0). Previously ANY omitted amount matched ANY stored
  // amount, so a resumed request could silently change the charged sum.
  const sameAmount =
    exp.mode === 'full' ||
    (exp.amountCents !== undefined && row.amount_cents === exp.amountCents) ||
    (exp.amountCents === undefined && row.amount_cents === 0);
  if (row.check_id !== exp.checkId || row.split_mode !== exp.mode || row.tip_cents !== exp.tipCents || !sameAmount) {
    throw conflict('idempotency_key was already used for a different payment request', 'idempotency_key_reused');
  }
}

/** Stored result for a finished key; null for a PENDING key (caller resumes); throws for FAILED. */
function replayFrom(row: PaymentRow): PayCheckResult | null {
  if (row.status === 'AUTHORIZED' || row.status === 'COMPLETED') {
    return {
      paymentId: row.external_payment_ref ?? row.square_payment_id ?? '',
      remainingCents: row.remaining_after_cents ?? 0,
      checkState: row.check_state === 'COMPLETED' ? 'COMPLETED' : 'OPEN',
      currency: row.currency ?? '',
      replayed: true,
    };
  }
  if (row.status === 'FAILED') {
    throw conflict('this payment attempt failed; start a new attempt with a new idempotency_key', 'payment_failed');
  }
  return null;
}

/**
 * HTTP status carried by a POS CLIENT error, if any. POS clients use
 * `.status`; our own httpError uses `.statusCode` — deliberately NOT read
 * here: payCheck's own validation errors (invalid(), badRequest) thrown
 * inside the transaction must never be misclassified as POS declines.
 */
function posHttpStatus(e: unknown): number | undefined {
  const s = (e as { status?: unknown })?.status;
  return typeof s === 'number' ? s : undefined;
}

/**
 * A 4xx (other than timeout/rate-limit) from any POS client is a definitive
 * rejection — EXCEPT 401/403/404 (F1-3): a dead merchant token or a vanished
 * POS order is a CONNECTION problem, not a card decline. Marking those
 * FAILED told the guest their card failed and hid a broken POS link.
 */
function isDefinitivePosError(e: unknown): boolean {
  const status = posHttpStatus(e);
  return (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429 &&
    status !== 401 &&
    status !== 403 &&
    status !== 404
  );
}

/** F1-3: statuses that mean "the POS link is broken", never "the card declined". */
function isPosUnavailableError(e: unknown): boolean {
  const status = posHttpStatus(e);
  return status !== undefined && (status === 401 || status === 403 || status === 404 || status >= 500);
}

/** Raw POS error code from the error object (server logs only — never sent to guests). */
function rawPosErrorCode(e: unknown): string | null {
  if (e instanceof SquareError) return squareErrorCode(e);
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code : null;
}

/**
 * B-2: guests only ever see this small stable enum — raw POS/provider
 * decline codes (Square's GENERIC_DECLINE, ADDRESS_VERIFICATION_FAILURE,
 * ...) are provider internals and stay in the server log. An unmapped raw
 * code yields null, and the caller falls back to 'payment_declined'.
 */
const GUEST_SAFE_ERROR_CODES: Record<string, string> = {
  CARD_DECLINED: 'card_declined',
  GENERIC_DECLINE: 'card_declined',
  DO_NOT_HONOR: 'card_declined',
  FRAUD_REJECTED: 'card_declined',
  TRANSACTION_REJECTED: 'card_declined',
  INSUFFICIENT_FUNDS: 'insufficient_funds',
  CVV_FAILURE: 'cvv_failed',
  INVALID_CVV: 'cvv_failed',
  INVALID_EXPIRATION: 'card_expired',
  EXPIRATION_FAILURE: 'card_expired',
  EXPIRED_CARD: 'card_expired',
  INVALID_CARD: 'invalid_card',
  INVALID_CARD_DATA: 'invalid_card',
  CARD_NOT_SUPPORTED: 'card_not_supported',
  UNSUPPORTED_CARD: 'card_not_supported',
  AUTHENTICATION_REQUIRED: 'authentication_required',
  VERIFICATION_REQUIRED: 'authentication_required',
  LIMIT_EXCEEDED: 'limit_exceeded',
  CARD_VELOCITY_EXCEEDED: 'limit_exceeded',
};

function posErrorCode(e: unknown): string | null {
  const raw = rawPosErrorCode(e);
  return raw ? (GUEST_SAFE_ERROR_CODES[raw] ?? null) : null;
}

export async function payCheck(input: PayCheckInput): Promise<PayCheckResult> {
  const checkRef = String(input.checkRef ?? '').trim();
  if (checkRef.length > 255) throw badRequest('invalid check reference');
  // F1-5: resolution is by internal id only (see PayCheckInput.checkId).
  if (!input.checkId) throw badRequest('checkId is required');
  const key = String(input.idempotencyKey).toLowerCase();
  if (!UUID_V4_RE.test(key)) throw badRequest('idempotency_key must be a UUID v4');
  const tipCents = input.tipCents ?? 0;
  if (!Number.isSafeInteger(tipCents) || tipCents < 0) throw badRequest(TIP_MSG);
  const requested = input.amountCents;
  if (requested !== undefined) {
    if (!Number.isSafeInteger(requested) || requested <= 0) throw badRequest('amount_cents must be a positive integer');
    if (tipCents > requested) throw badRequest(TIP_MSG);
  }
  // F1-4: a split mode without an amount used to charge the FULL remaining
  // balance (amount = requested ?? remaining). The mode is a promise that
  // the guest chose a share — never silently upgrade it to the whole bill.
  if (input.mode !== 'full' && requested === undefined) {
    throw badRequest('amount_cents is required for split payments');
  }

  // Resolve the check -> its location -> the location's POS adapter + token.
  // From here on, every POS call goes through ctx.adapter: a Clover location
  // can never reach Square and vice versa.
  const chk = await query<{ id: string }>(`SELECT id FROM checks WHERE id = $1`, [input.checkId]);
  if (chk.rowCount === 0) throw badRequest('check not found');
  const checkId = chk.rows[0].id;
  const ctx = await getCheckPos(checkId);
  const { adapter, posType, token } = ctx;
  const nativeRef = ctx.checkRef;
  // v0.8.12 (F9-2): demo locations are SANDBOX-ONLY. Their "test mode,
  // nothing is charged" promise rests entirely on the Square
  // environment; if the platform ever flips to production, a demo
  // location still pointing at sandbox credentials (or, worse, at a
  // seller's live account) must refuse payment attempts outright
  // rather than charge — or fail confusingly against — a real card.
  if (ctx.demo && config.squareEnv === 'production') {
    throw badRequest('demo location: payments are disabled while Square is in production mode');
  }
  // F1-15: a location with no configured currency used to skip the D-6
  // mismatch check silently. Locations always carry CAD by schema default,
  // so a missing value means broken data — refuse outside demo mode.
  if (!ctx.currency && !ctx.demo) {
    throw badRequest('this location has no billing currency configured');
  }

  // v0.10.0: a location provisioned from the founder admin before the
  // restaurant connects its POS has NO credential row, so ctx.token is
  // undefined. Refuse card charges here with a clean, stable error —
  // never let the attempt reach an adapter, where a token-less Square
  // call would surface as a generic 500 (and could never be mistaken
  // for a charge against the platform env token: that fallback is
  // demo-only and sq() refuses token-less calls outright).
  if (input.source.kind === 'card' && !token) {
    throw httpError(
      409,
      'this restaurant has not connected its payment system yet — card payments are unavailable until it does',
      'pos_not_connected',
    );
  }

  if (input.source.kind === 'card' && !adapter.chargeCard) {
    throw badRequest(`card payments are not supported for ${posType} locations yet`);
  }
  // Card token allow-list per POS (what the guest browser SDK returns).
  // F1-17: use the strict exported pattern for Square (it was defined but
  // unused while a looser inline regex ran), and bound every POS's token.
  if (input.source.kind === 'card') {
    const t = input.source.nonce;
    const ok =
      posType === 'square' ? CARD_NONCE_RE.test(t) :
      posType === 'clover' ? /^clv_[A-Za-z0-9_-]{1,200}$/i.test(t) :
      posType === 'helcim' ? t.length >= 8 && t.length <= 200 :
      false;
    if (!ok) throw badRequest('invalid card token');
  }

  // ---- Phase A: reserve the idempotency key (autocommit, before the main transaction) ----
  const myRowId = randomUUID();
  await query(
    `INSERT INTO payments(id, check_id, amount_cents, tip_cents, split_mode, payer_label, status, idempotency_key, recorded_by)
     VALUES ($1,$2,$3,$4,$5,$6,'PENDING',$7,$8)
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [myRowId, checkId, requested ?? 0, tipCents, input.mode, input.payerLabel ?? null, key, input.recordedBy ?? null],
  );
  const found = await query<PaymentRow>(`SELECT * FROM payments WHERE idempotency_key = $1`, [key]);
  const reservation = found.rows[0];
  if (!reservation) throw new Error('payment reservation vanished');
  // Portable "created by us" check: pg-mem reports rowCount=1 even when ON CONFLICT
  // DO NOTHING skips the insert, so compare the row id instead of trusting rowCount.
  const created = reservation.id === myRowId;
  if (!created) {
    assertSameRequest(reservation, { checkId, mode: input.mode, amountCents: requested, tipCents });
    const replay = replayFrom(reservation);
    if (replay) return replay; // already done: return the stored result, do NOT charge again
  }
  const resumed = !created; // an earlier attempt with this key is still PENDING (outcome unknown)

  // Set once the POS has accepted the charge; after that a failure must never be recorded as "FAILED".
  let chargeCreated = false;
  // FPA-10 M2: the landed charge's coordinates, hoisted out of the
  // transaction closure so the catch block can RETURN them (standing
  // law: never throw after a charge has landed — log and return the
  // payment id) instead of answering 409 payment_needs_reconciliation.
  let landedPaymentId: string | null = null;
  let landedRemainingCents = 0;
  let landedCurrency = '';

  try {
    return await withTx(async (client): Promise<PayCheckResult> => {
      const lockedCheck = await client.query(`SELECT * FROM checks WHERE id = $1${forUpdate()}`, [checkId]);
      const check = lockedCheck.rows[0];
      if (!check) throw badRequest('check not found');

      // Re-read our row under the lock: a concurrent request with the same key may have finished meanwhile.
      const cur = await client.query(`SELECT * FROM payments WHERE idempotency_key = $1`, [key]);
      const curRow = cur.rows[0] as PaymentRow | undefined;
      if (!curRow) throw conflict('payment attempt was cancelled; start again', 'payment_cancelled');
      const replay = replayFrom(curRow);
      if (replay) return replay;

      // Live state from the location's POS; tenders are the source of truth.
      // Square keeps its verified raw-order path; other POS go through the adapter.
      let remaining: number;
      let currency: string;
      let posTotalCents = 0;
      // FB2-C M3: the retrieved Square order is kept in scope for the
      // whole transaction — the completion tail unions its tenders into
      // the PayOrder list (POS-native tenders have no payments row).
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let squareOrder: any;
      if (posType === 'square') {
        const { order } = await retrieveOrder(nativeRef, token);
        squareOrder = order;
        remaining = orderRemaining(order);
        currency = order?.total_money?.currency;
      } else {
        const detail = await adapter.getCheckDetail(nativeRef, token);
        remaining = detail.remainingCents;
        currency = detail.currency;
        posTotalCents = detail.totalCents;
      }
      if (!currency) throw new Error('POS check has no currency');

      // D-6: the LOCATION's currency is authoritative. A POS check whose
      // currency disagrees means the location is bound to a POS account
      // in another currency — charging would settle in the wrong currency
      // while our books record the location's. Refuse (the demo location
      // is exempt: its sandbox account is USD while the location is CAD,
      // and it never moves real money).
      if (ctx.currency && currency.toUpperCase() !== ctx.currency.toUpperCase()) {
        if (ctx.demo) {
          console.warn(`[pay] demo location currency mismatch: location=${ctx.currency} POS=${currency} (allowed for demo)`);
        } else {
          throw badRequest(
            `this check is in ${currency} but the location bills in ${ctx.currency} — the POS account currency does not match the location`,
          );
        }
      }

      // E-4 + F1-1: tender-blind adapters report the FULL total as
      // remaining even after earlier payments settled (their detail has no
      // tender list), so the chargeable remaining is computed from our own
      // ledger. Three corrections over the original cap:
      //  - amounts only: tips are extra money ON TOP of the bill, so
      //    subtracting them from the bill total under-collected by the tip
      //    sum and the check could never close;
      //  - the base is the FRESH POS total (the link-time total_cents is a
      //    snapshot — a discount applied in the POS afterwards must lower
      //    what guests can be charged);
      //  - PENDING rows that already carry a tender ref are counted: the
      //    charge landed at the POS even though our row never finalized.
      //  - v0.8.15 (C3-1-6): PENDING rows whose charge_started_at marker
      //    is set are ALSO counted — an attempt that crashed between the
      //    charge and the ref write is invisible otherwise, and a
      //    DIFFERENT guest (new key) could be charged the same money
      //    again. Counting them errs toward under-charging, the safe
      //    side, until reconcile resolves the stranded row.
      if (TENDER_BLIND_POS.has(posType)) {
        const base = posTotalCents > 0 ? posTotalCents : check.total_cents;
        if (base > 0) {
          const settled = await client.query<{ s: string }>(
            `SELECT COALESCE(SUM(amount_cents), 0) AS s FROM payments
             WHERE check_id = $1 AND (status IN ('AUTHORIZED','COMPLETED')
               OR (status = 'PENDING' AND pos_tender_ref IS NOT NULL)
               OR (status = 'PENDING' AND charge_started_at IS NOT NULL))`,
            [checkId],
          );
          remaining = Math.max(0, base - Number(settled.rows[0]?.s ?? 0));
        }
      }

      // D-1 resume guard: a resumed PENDING row that already carries a
      // persisted POS tender ref means the first attempt DID create the
      // charge — the ref is written the moment the charge lands, outside
      // the transaction. Such a request must never reach the adapter's
      // charge again: some adapters (Clover) have no native idempotency
      // on their charge endpoint, so a blind retry double-charges the
      // guest. The outcome is resolved from the live POS detail instead.
      // v0.7.3 (F1-8): the guard now covers external payments too, not
      // just card — a resumed cash recording with a ref must not record
      // the same money twice either.
      const resumeResolved = resumed && !!curRow.pos_tender_ref;

      // F1-2: a resumed attempt whose charge_started_at marker is set but
      // which never landed a tender ref sits in the crash window between
      // "the POS charged" and "the ref write persisted". On adapters
      // WITHOUT native idempotency a blind retry can charge twice, so the
      // attempt stops here and staff/reconcile resolve it — never a guess.
      if (resumed && !resumeResolved && curRow.charge_started_at && !adapter.nativeIdempotency) {
        throw httpError(
          409,
          'the earlier attempt may have been charged; staff will verify the bill before any new charge',
          'payment_needs_reconciliation',
        );
      }

      // For a resumed key, a failed validation may mean "the first attempt already charged": never answer
      // with a plain 400 that invites a second charge under a new key.
      const invalid = (msg: string): Error =>
        resumed
          ? httpError(
              409,
              'could not confirm the earlier attempt with this idempotency_key; check the bill balance before paying again',
              'payment_state_unknown',
            )
          : badRequest(msg);

      let amount: number;
      if (resumeResolved) {
        // The amount that matters is the one the first attempt charged.
        amount = curRow.amount_cents;
      } else {
        if (remaining <= 0) throw invalid('check is already fully paid');
        amount = requested ?? remaining;
        if (input.mode === 'full') amount = remaining;
        if (!Number.isInteger(amount) || amount <= 0 || amount > remaining) {
          throw invalid(`amount_cents must be between 1 and ${remaining}`);
        }
        // F1-18: through invalid(), not badRequest — on a resumed key a
        // plain 400 makes the client discard the attempt and start a new
        // key, which is exactly what the resume semantics exist to avoid.
        if (tipCents > amount) throw invalid(TIP_MSG);
      }

      // Non-Square adapters record external payments atomically (no split
      // authorize/PayOrder flow): they only support full-balance payments.
      if (posType !== 'square' && input.source.kind === 'external' && amount !== remaining) {
        throw invalid(`partial payments are not supported for ${posType}; pay the full remaining balance`);
      }

      const existing = await client.query(
        `SELECT COUNT(*)::int AS n FROM payments WHERE check_id = $1 AND status IN ('AUTHORIZED','COMPLETED')`,
        [check.id],
      );
      const isFirst = (existing.rows[0]?.n ?? 0) === 0;

      let externalPaymentId: string;
      let newRemaining: number;
      let resultCurrency = currency;

      // C3-2-1 (migration 032): the commission fee decision made for
      // THIS payment, stamped on the row by the settle UPDATE below so
      // the missing-fee sweep can honor the plan/rate in force at
      // charge time instead of re-judging with today's plan. External
      // (staff-recorded) payments never carry a fee; the card branch
      // fills in 'commission' (+ the bps applied) or 'subscription'
      // once the billing account is known. A failed billing lookup
      // leaves the row unstamped and the sweep's bounded-window legacy
      // fallback judges it, exactly as before this column existed.
      let feeDecision: 'commission' | 'subscription' | 'external' | null =
        input.source.kind === 'external' ? 'external' : null;
      let feeDecisionBps: number | null = null;

      // F1-2: durable "a charge is about to happen" marker, written in
      // autocommit BEFORE any POS charge call in the branches below. If
      // the process dies between the charge and the tender-ref write, a
      // resumed request finds this marker (see the guard above) instead
      // of charging blind on adapters without native idempotency.
      // F2-3: the same write persists the FINAL amount + tip — the
      // reservation row stores amount 0 for full-mode payments, and
      // reconcile's amount matching is blind without the real figure if
      // the post-charge write is lost.
      const markChargeStarted = async (): Promise<void> => {
        // v0.8.15 (C3-1-3): FAIL CLOSED. This write used to swallow its
        // own failure and charge anyway — under pool saturation (each
        // in-flight payment holds a transaction connection while these
        // autocommit writes need a second one) the marker silently went
        // missing, which disarmed the F1-2/D-1 crash-window guards
        // while the card was still charged. If the marker cannot be
        // persisted, the charge must not happen: refuse with a
        // retryable 503 before any POS call.
        try {
          // FPA-10 M3: through the dedicated durable-write pool, not
          // the global pool the open transaction is drawing from.
          await durableQuery(
            `UPDATE payments SET charge_started_at = COALESCE(charge_started_at, now()),
               amount_cents = $2, tip_cents = $3
             WHERE idempotency_key = $1 AND status = 'PENDING'`,
            [key, amount, tipCents],
          );
        } catch (e) {
          console.error('[payments] charge_started_at could not be persisted; refusing to charge:', e);
          throw httpError(503, 'the payment service is temporarily unavailable — please ask staff', 'pos_unavailable');
        }
      };

      // v0.8.15 (C3-1-3): post-charge durable writes (tender ref, fee
      // ledger) get bounded retries before giving up — a transient
      // pool timeout must not be the single attempt that decides
      // whether a landed charge stays reconcilable. Failures are
      // still logged loudly after the last attempt (never silent).
      const persistDurable = async (label: string, fn: () => Promise<unknown>): Promise<void> => {
        let lastErr: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            await fn();
            return;
          } catch (e) {
            lastErr = e;
            if (attempt < 3) await new Promise((r) => setTimeout(r, 25 * attempt));
          }
        }
        console.error(`[payments] ${label} failed after 3 attempts:`, lastErr);
      };

      if (resumeResolved) {
        // D-1: resolve the stranded charge WITHOUT charging again. The
        // shared completion tail below finalizes the row/check/table from
        // these values, exactly as if the charge had just returned.
        chargeCreated = true; // money exists at the POS; a failure from here must never mark the row FAILED
        externalPaymentId = curRow.pos_tender_ref!;
        landedPaymentId = externalPaymentId; // FPA-10 M2
        // `remaining` already excludes this charge: live tenders reflect
        // it on tender-capable POS, and the F1-1 cap counts PENDING rows
        // carrying a tender ref on tender-blind ones.
        // v0.8.15 (C3-1-2): for Square this is now actually true — the
        // pre-charge figure is tender-aware (C3-1-1), so a resolved
        // authorization no longer reads as "the full total still due"
        // and strands the check at AUTHORIZED forever.
        newRemaining = remaining;
        landedRemainingCents = Math.max(0, newRemaining); // FPA-10 M2
        landedCurrency = resultCurrency; // FPA-10 M2
        // Commission fee, if the first attempt died before recording it
        // (card only — external recordings never carry a fee; mirrors
        // reconcile F-7; an existing fee row makes this a no-op).
        if (input.source.kind === 'card' && ctx.locationId) {
          try {
            // FB2-C M5: this read runs INSIDE the withTx closure — it
            // goes through the transaction client, not the global pool
            // (a second pooled connection per in-flight payment was the
            // starvation shape FPA-10 M3 set out to remove).
            const priorFee = await client.query<{ n: number }>(
              `SELECT COUNT(*)::int AS n FROM fee_ledger WHERE payment_row_id = $1 AND method IN ('square_app_fee','accrued')`,
              [reservation.id],
            );
            if ((priorFee.rows[0]?.n ?? 0) === 0) {
              const acct = await ensureBillingAccount(ctx.locationId);
              if (effectivePlan(acct) === 'commission') {
                const fee = feeFor(curRow.amount_cents + curRow.tip_cents, acct.commission_bps);
                if (fee > 0) {
                  // FB2-C M5: the fee write itself stays AUTOCOMMIT (it
                  // must survive a rollback of this transaction — the
                  // charge it belongs to already landed), but it now
                  // draws from the durable pool via persistDurable +
                  // recordFee's executor, not the global pool.
                  await persistDurable('resume fee recording', () =>
                    recordFee({
                      locationId: ctx.locationId,
                      paymentRowId: reservation.id,
                      posPaymentRef: externalPaymentId,
                      chargeCents: curRow.amount_cents + curRow.tip_cents,
                      feeCents: fee,
                      currency,
                      method: posType === 'square' ? 'square_app_fee' : 'accrued',
                    }, durableQuery),
                  );
                }
              }
            }
          } catch (feeErr) {
            console.error('[payments] resume fee recording failed:', feeErr);
          }
        }
        // v0.8.15 (C3-1-2): a resolved Square CARD charge that covers the
        // bill may still sit on an OPEN Square order — the first attempt
        // can die after the adapter's charge but before its PayOrder, and
        // the completion tail below only re-runs PayOrder for external
        // payments. Retry the close-out here under the same deterministic
        // key the tail uses; a failure is logged for reconcile, never
        // thrown (the money exists; the tail still finalizes our rows).
        if (posType === 'square' && input.source.kind === 'card' && remaining <= 0) {
          try {
            // FB2-C M5: through the transaction client (this runs
            // inside withTx), not a second global-pool connection.
            const rows = await client.query<{ pid: string }>(
              // FPA-10 M1: PayOrder lists are built from the order's own
              // tenders (standing law) — a stranded PENDING row carrying
              // a POS tender ref IS a tender at Square even though our
              // row never finalized, and a list that omits an
              // already-tendered payment is rejected by Square. Include
              // those PENDING rows alongside AUTHORIZED/COMPLETED.
              `SELECT DISTINCT COALESCE(square_payment_id, external_payment_ref, pos_tender_ref) AS pid
               FROM payments WHERE check_id = $1
                 AND (status IN ('AUTHORIZED','COMPLETED')
                      OR (status = 'PENDING' AND (pos_tender_ref IS NOT NULL OR square_payment_id IS NOT NULL)))
                 AND COALESCE(square_payment_id, external_payment_ref, pos_tender_ref) IS NOT NULL`,
              [checkId],
            );
            const ids = rows.rows.map((r) => String(r.pid));
            if (!ids.includes(externalPaymentId)) ids.push(externalPaymentId);
            // FB2-C M3 (CONFIRMED High — the FB2-C flip condition):
            // the DB-derived list omits POS-native tenders (a waiter
            // tendering part of the bill directly in Square leaves no
            // payments row). Union in the order's OWN tenders, exactly
            // like the Square adapter's tenderPaymentIds does for the
            // live charge path. A failed read-back keeps the DB list
            // (the pre-FB2-C behaviour) rather than stranding the
            // close-out entirely.
            try {
              const { order: freshOrder } = await retrieveOrder(nativeRef, token);
              for (const t of (freshOrder?.tenders ?? []) as Array<{ payment_id?: unknown; id?: unknown }>) {
                const pid = String(t?.payment_id ?? t?.id ?? '');
                if (pid && !ids.includes(pid)) ids.push(pid);
              }
            } catch (readErr) {
              console.error(`[payments] resume close-out: order read-back for the tender union failed (check ${nativeRef}); using the DB-derived list:`, readErr);
            }
            await payOrder(nativeRef, ids, `${key}:payorder`, token);
          } catch (e) {
            console.error(`[payments] resume close-out PayOrder failed (check ${nativeRef}, key ${key}); needs reconcile:`, e);
          }
        }
      } else if (input.source.kind === 'card') {
        // ---- Card payment via the location's adapter ----
        // The adapter charges the provider SDK token and closes the POS
        // check when the payment covers the balance. priorPaymentIds lets
        // Square PayOrder close a check paid across several card attempts.
        const prior = await client.query(
          `SELECT COALESCE(external_payment_ref, square_payment_id) AS pid FROM payments
           WHERE check_id = $1 AND status IN ('AUTHORIZED','COMPLETED')
             AND COALESCE(external_payment_ref, square_payment_id) IS NOT NULL
           ORDER BY created_at ASC`,
          [check.id],
        );
        // v0.4 billing: on the commission plan, this charge carries our 2%
        // fee. Square locations collect it in-flight as an application fee;
        // other POS accrue it in the fee ledger for monthly collection.
        // Subscription-plan locations are never charged per payment.
        let feeCents = 0;
        if (ctx.locationId) {
          const acct = await ensureBillingAccount(ctx.locationId).catch((e) => {
            // Never silent (v0.6.4): a billing lookup failure means this charge
            // goes out with NO fee — that must be visible in the logs.
            console.error('[payments] ensureBillingAccount failed; charging without a fee:', e);
            return null;
          });
          if (acct) {
            if (effectivePlan(acct) === 'commission') {
              feeCents = feeFor(amount + tipCents, acct.commission_bps);
              feeDecision = 'commission';
              feeDecisionBps = acct.commission_bps;
            } else {
              feeDecision = 'subscription';
            }
          }
        }
        await markChargeStarted();
        const res = await adapter.chargeCard!({
          checkId: nativeRef,
          amountCents: amount,
          currency,
          cardToken: input.source.nonce,
          tipCents,
          idempotencyKey: key,
          priorPaymentIds: prior.rows.map((r) => String(r.pid)),
          card: ctx.card,
          token,
          appFeeCents: posType === 'square' ? feeCents : 0,
          clientIp: input.clientIp,
        });
        chargeCreated = true;
        externalPaymentId = res.paymentId;
        // F3-1: null remaining = the charge landed but the read-back
        // failed. Keep the pre-charge remaining (> 0 here) so the check
        // can never auto-complete on an unknown balance.
        newRemaining = res.remainingCents ?? remaining;
        resultCurrency = res.currency || currency;
        // FPA-10 M2: capture the landed charge for the catch block.
        landedPaymentId = externalPaymentId;
        landedRemainingCents = Math.max(0, newRemaining);
        landedCurrency = resultCurrency;
        if (feeCents > 0 && ctx.locationId) {
          // Autocommit on purpose (same reasoning as the H5 tender-ref write
          // below): Square may already have taken this fee, so the ledger
          // row must survive even if the surrounding transaction rolls back.
          // v0.8.15 (C3-1-3): bounded retries via persistDurable — if the
          // write still fails, money was taken (or a fee is owed) with no
          // ledger row, which persistDurable logs loudly for reconciliation.
          await persistDurable('recordFee after a successful charge', () =>
            recordFee({
              locationId: ctx.locationId,
              paymentRowId: reservation.id,
              posPaymentRef: res.paymentId,
              chargeCents: amount + tipCents,
              feeCents,
              currency: resultCurrency,
              method: posType === 'square' && res.feeCollected ? 'square_app_fee' : 'accrued',
            }, durableQuery),
          );
        }
        // H5 fix: persist the POS reference outside the transaction (see above).
        // FPA-10 M3: via persistDurable on the dedicated durable pool.
        await persistDurable('failed to persist pos_tender_ref', () =>
          durableQuery(
            `UPDATE payments SET pos_tender_ref = $2, amount_cents = $3, tip_cents = $4
             WHERE idempotency_key = $1 AND status = 'PENDING'`,
            [key, res.paymentId, amount, tipCents],
          ),
        );
      } else if (posType === 'square') {
        // ---- Square orchestration (unchanged verified flow; order already retrieved above) ----
        // This branch only runs for EXTERNAL (cash) payments now; card
        // payments go through adapter.chargeCard above.
        await markChargeStarted();
        const { payment } = await createPayment(
          {
            orderId: nativeRef,
            amountCents: amount,
            currency,
            sourceId: 'EXTERNAL',
            tipCents,
            autocomplete: false,
            idempotencyKey: key, // same key as our payments row => Square dedupes a resumed request
            externalSource: input.source.kind === 'external' ? input.source.label : undefined,
          },
          token,
        );
        chargeCreated = true;
        externalPaymentId = payment.id;
        // v0.8.15 (C3-1-1/C3-1-2): `remaining` is now tender-aware (see
        // orderRemaining), so this subtraction starts from a figure that
        // already reflects earlier authorizations.
        newRemaining = remaining - amount;
        // FPA-10 M2: capture the landed charge for the catch block.
        landedPaymentId = externalPaymentId;
        landedRemainingCents = Math.max(0, newRemaining);
        landedCurrency = resultCurrency;
        // H5 fix: persist the POS reference outside the transaction (see above).
        // FPA-10 M3: via persistDurable on the dedicated durable pool.
        await persistDurable('failed to persist pos_tender_ref', () =>
          durableQuery(
            `UPDATE payments SET pos_tender_ref = $2, amount_cents = $3, tip_cents = $4
             WHERE idempotency_key = $1 AND status = 'PENDING'`,
            [key, payment.id, amount, tipCents],
          ),
        );
      } else {
        // ---- Generic external payment via the location's adapter ----
        await markChargeStarted();
        const res = await adapter.recordExternalPayment(
          nativeRef,
          amount,
          currency,
          input.source.kind === 'external' ? input.source.label : 'card',
          key,
          token,
        );
        chargeCreated = true;
        externalPaymentId = res.paymentId;
        // F3-1: null remaining = the charge landed but the read-back
        // failed. Keep the pre-charge remaining (> 0 here) so the check
        // can never auto-complete on an unknown balance.
        newRemaining = res.remainingCents ?? remaining;
        resultCurrency = res.currency || currency;
        // FPA-10 M2: capture the landed charge for the catch block.
        landedPaymentId = externalPaymentId;
        landedRemainingCents = Math.max(0, newRemaining);
        landedCurrency = resultCurrency;
        // H5 parity with the card/Square branches: persist the POS ref
        // outside the transaction so a rollback leaves the row reconcilable.
        // FPA-10 M3: via persistDurable on the dedicated durable pool.
        await persistDurable('failed to persist pos_tender_ref', () =>
          durableQuery(
            `UPDATE payments SET pos_tender_ref = $2, amount_cents = $3, tip_cents = $4
             WHERE idempotency_key = $1 AND status = 'PENDING'`,
            [key, res.paymentId, amount, tipCents],
          ),
        );
      }

      const completes = newRemaining <= 0;
      const checkState: 'OPEN' | 'COMPLETED' = completes ? 'COMPLETED' : 'OPEN';

      await client.query(
        `UPDATE payments SET status='AUTHORIZED', square_payment_id=$1, external_payment_ref=$2, amount_cents=$3, tip_cents=$4,
           remaining_after_cents=$5, check_state=$6, currency=$7,
           fee_decision=COALESCE(fee_decision,$9), fee_bps=COALESCE(fee_bps,$10)
         WHERE idempotency_key=$8`,
        [posType === 'square' ? externalPaymentId : null, externalPaymentId, amount, tipCents, Math.max(0, newRemaining), checkState, resultCurrency, key, feeDecision, feeDecisionBps],
      );

      if (completes) {
        // Square EXTERNAL (cash) payments still need the explicit PayOrder
        // close here; Square CARD payments were already closed inside
        // adapter.chargeCard, and other adapters close inside
        // recordExternalPayment/chargeCard.
        if (posType === 'square' && input.source.kind === 'external') {
          // FPA-10 M1: build the list from the order's own tenders
          // (standing law) — stranded PENDING rows carrying a POS
          // tender ref are tenders at Square too, and omitting an
          // already-tendered payment makes Square reject PayOrder.
          // FB2-C M3: the rows below are only OUR ids — the union with
          // the order's own tenders happens right after the query.
          const rows = await client.query(
            `SELECT DISTINCT COALESCE(square_payment_id, external_payment_ref, pos_tender_ref) AS pid
             FROM payments WHERE check_id=$1
               AND (status IN ('AUTHORIZED','COMPLETED')
                    OR (status = 'PENDING' AND (pos_tender_ref IS NOT NULL OR square_payment_id IS NOT NULL)))
               AND COALESCE(square_payment_id, external_payment_ref, pos_tender_ref) IS NOT NULL`,
            [check.id],
          );
          const ids: string[] = rows.rows.map((r) => String(r.pid));
          // FB2-C M3 (CONFIRMED High): union in the order's OWN tenders
          // (already retrieved at the top of this transaction) — a
          // POS-native tender has no payments row, and Square rejects a
          // PayOrder list that omits an already-tendered payment.
          for (const t of (squareOrder?.tenders ?? []) as Array<{ payment_id?: unknown; id?: unknown }>) {
            const pid = String(t?.payment_id ?? t?.id ?? '');
            if (pid && !ids.includes(pid)) ids.push(pid);
          }
          await payOrder(nativeRef, ids, `${key}:payorder`, token);
        }
        await client.query(`UPDATE payments SET status='COMPLETED' WHERE check_id=$1 AND status='AUTHORIZED'`, [check.id]);
        await client.query(`UPDATE checks SET state='COMPLETED' WHERE id=$1`, [check.id]);
        if (check.table_id) {
          // v0.10.5 (C3-6-2): conditional flip (F2-9 shape) — if the table
          // has meanwhile been re-seated with another OPEN check, this
          // settlement must not flip it to PAID under the new party. The
          // 'paid' event is written only when the flip lands.
          const tu = await client.query(
            `UPDATE tables SET state='PAID' WHERE id=$1 AND state IN ('SEATED','PAYING')
             AND NOT EXISTS (SELECT 1 FROM checks WHERE table_id = $1 AND state = 'OPEN')`,
            [check.table_id],
          );
          if ((tu.rowCount ?? 0) > 0) {
            await client.query(`INSERT INTO events(id, table_id, check_id, type) VALUES($1,$2,$3,'paid')`, [
              randomUUID(),
              check.table_id,
              check.id,
            ]);
          }
        }
      } else if (check.table_id) {
        await client.query(`UPDATE tables SET state='PAYING' WHERE id=$1 AND state IN ('SEATED','PAYING')`, [check.table_id]);
        await client.query(`INSERT INTO events(id, table_id, check_id, type) VALUES($1,$2,$3,$4)`, [
          randomUUID(),
          check.table_id,
          check.id,
          isFirst ? 'first_payment' : 'partial_payment',
        ]);
      }
      return { paymentId: externalPaymentId, remainingCents: Math.max(0, newRemaining), checkState, currency: resultCurrency, replayed: false };
    });
  } catch (e) {
    // The transaction has rolled back here, so these writes are outside it and do persist.
    if (chargeCreated) {
      // The POS accepted money but our DB work rolled back. Leave the row PENDING
      // (retry with the same key resumes safely) and surface it loudly; a reconciliation job must pick these up.
      console.error(`[payments] RECONCILE: POS payment created but bill not closed (check ${nativeRef}, key ${key}):`, e);
      // FPA-10 M2 (standing law, verbatim): "never throw after a charge
      // has landed — log and return the payment id". The row stays
      // PENDING with its tender ref persisted (H5 write above), so
      // reconcile / a same-key retry finishes the settle without ever
      // re-charging; needsReconciliation flags that state to callers.
      // The 409 survives only for the should-never-happen case where
      // the charge landed but we captured no payment id at all.
      if (landedPaymentId) {
        return {
          paymentId: landedPaymentId,
          remainingCents: landedRemainingCents,
          checkState: 'OPEN',
          currency: landedCurrency,
          replayed: false,
          needsReconciliation: true,
        };
      }
      throw httpError(
        409,
        'the payment was taken but the bill could not be closed; ask staff to check the table',
        'payment_needs_reconciliation',
      );
    }
    if (rawPosErrorCode(e) === 'IDEMPOTENCY_KEY_REUSED') {
      // v0.8.15 (C3-1-4): Square saw this key before with a different
      // payload — a resumed request re-sends the key with a fresh nonce
      // (F8-1). The first attempt may well have charged (its tender ref
      // is exactly what can be missing, F1-2), so the outcome is UNKNOWN,
      // never a definitive decline: the row stays PENDING and the guest
      // gets the reconcilable 409, mirroring refunds.ts (F1-12). Before
      // this, the definitive branch below marked the row FAILED and
      // answered 402 while money could exist at Square.
      console.error(`[payments] POS reported IDEMPOTENCY_KEY_REUSED (key ${key}); outcome unknown:`, e);
      throw httpError(
        409,
        'the payment was taken but the bill could not be closed; ask staff to check the table',
        'payment_needs_reconciliation',
      );
    }
    if (isPosUnavailableError(e)) {
      // F1-3: the POS LINK failed (dead merchant token, vanished order,
      // POS 5xx) — not a decline. The row stays PENDING so the same key
      // resumes once the connection is fixed, and the guest hears "ask
      // staff", never "your card failed".
      console.error(`[payments] POS unavailable while paying (key ${key}):`, e);
      throw httpError(503, 'the payment service is temporarily unavailable — please ask staff', 'pos_unavailable');
    }
    if (isDefinitivePosError(e)) {
      // The POS rejected the request outright (declined card, bad token, ...): terminal for this key.
      // v0.6.4: the ref guards mirror the key-freeing DELETE below — if a
      // tender ref was already persisted (H5), a charge may exist at the POS
      // and the row must stay reconcilable instead of being marked FAILED.
      await query(
        `UPDATE payments SET status='FAILED' WHERE idempotency_key=$1 AND status='PENDING'
         AND pos_tender_ref IS NULL AND external_payment_ref IS NULL AND square_payment_id IS NULL`,
        [key],
      ).catch(() => undefined);
      // B-2: the raw provider code stays in the server log; the guest only
      // ever receives the mapped guest-safe code.
      console.error(`[payments] POS definitively rejected payment (key ${key}): raw code ${rawPosErrorCode(e) ?? 'n/a'} — ${e instanceof Error ? e.message.slice(0, 200) : ''}`);
      const code = posErrorCode(e);
      throw httpError(402, 'the payment could not be completed', code ?? 'payment_declined');
    }
    if (created && isClientError(e)) {
      // Our own validation failed before anything was charged: free the key so it can be reused.
      await query(
        `DELETE FROM payments WHERE idempotency_key=$1 AND status='PENDING' AND external_payment_ref IS NULL AND square_payment_id IS NULL`,
        [key],
      ).catch(() => undefined);
    }
    throw e;
  }
}
