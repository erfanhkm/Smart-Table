// POS webhooks drive the table state machine in real time.
//
// v0.3 multi-POS:
// - Square keeps its verified dedicated handler at /api/webhooks/square
//   (order.updated / payment.updated). Unchanged behavior.
// - Other POS use /api/webhooks/:posType, which verifies via the location's
//   adapter (adapter.parseWebhookEvent) and applies the normalized PosEvents.
//   Handled idempotently via webhook_events; a periodic reconciliation job
//   (see README) covers missed deliveries.
//
// Fail-closed: with NODE_ENV=production the app refuses to boot without
// SQUARE_WEBHOOK_SIGNATURE_KEY (config.assertSafeConfig). In non-production an unsigned
// webhook is accepted but a loud warning is printed for every one.
import { FastifyInstance } from 'fastify';
import type { IncomingHttpHeaders } from 'node:http';
import { randomUUID } from 'node:crypto';
import { query } from '../db.js';
import { config } from '../config.js';
import { verifySquareWebhook } from '../crypto.js';
import { assertPosType, PosType } from '../services/pos/types.js';
import { getAdapter } from '../services/pos/registry.js';
import { getCheckPos } from '../services/pos/context.js';
import { raiseServiceAlert } from '../services/alerts.js';

export const WEBHOOK_PATH = '/api/webhooks/square';

/**
 * The exact URL Square signed: pinned to APP_URL + path (v0.6.4). This used to
 * be rebuilt from X-Forwarded-Proto / X-Forwarded-Host when behind a proxy —
 * deterministic config beats client-influenced headers: a forwarder that
 * stopped sending those headers (or a second proxy hop) silently broke
 * signature verification for every webhook. APP_URL is the URL registered in
 * the Square dashboard, so it is the URL Square signs.
 */
export function webhookNotificationUrl(
  c: { appUrl: string } = config,
): string {
  // Normalize a trailing slash in APP_URL — a doubled slash would break
  // the URL Square signed and fail every verification.
  return `${c.appUrl.replace(/\/+$/, '')}${WEBHOOK_PATH}`;
}

/**
 * Map a Square payment status onto our internal payment status, or null when
 * the event must not touch the row (v0.6.4). Square's raw vocabulary must
 * never be stored verbatim: an APPROVED event arriving after a COMPLETED one
 * (out-of-order delivery) previously REGRESSED the row.
 */
export function mapSquarePaymentStatus(s: unknown): string | null {
  if (s === 'APPROVED') return 'AUTHORIZED';
  if (s === 'COMPLETED') return 'COMPLETED';
  // CANCELED / unknown: our own cancel + refund flows own those transitions.
  return null;
}

/** Forward-only ordering for payment statuses; terminal states rank highest. */
export function paymentStatusRank(s: string): number {
  switch (s) {
    case 'PENDING': return 0;
    case 'AUTHORIZED': return 1;
    case 'COMPLETED': return 2;
    default: return 3; // FAILED / REFUNDED / anything terminal
  }
}

/**
 * All OPEN check rows matching a (pos_type, external_check_ref) pair.
 * FPA-09 M2: a per-location POS ref is only unique PER MERCHANT — two
 * tenants on the same POS can hold the same ref at once, so a ref alone
 * never identifies a check across tenants.
 */
async function findOpenChecks(
  posType: PosType,
  checkRef: string,
): Promise<Array<{ id: string; table_id: string | null }>> {
  const c = await query<{ id: string; table_id: string | null }>(
    `SELECT id, table_id FROM checks WHERE pos_type = $1 AND external_check_ref = $2 AND state = 'OPEN'`,
    [posType, checkRef],
  );
  return c.rows;
}

/**
 * Close exactly one check row, by id.
 * F3-5: transition guard — only the OPEN->COMPLETED edge acts. A late
 * or repeated event for an already-completed check must not re-flip
 * its (possibly re-seated) table or insert duplicate 'paid' events.
 */
async function closeCheckById(checkId: string): Promise<void> {
  const c = await query(
    `UPDATE checks SET state='COMPLETED' WHERE id=$1 AND state='OPEN' RETURNING id, table_id`,
    [checkId],
  );
  if (c.rowCount > 0 && c.rows[0].table_id) {
    await flipTablePaid(c.rows[0].table_id, c.rows[0].id);
  }
}

/**
 * Close the check a (pos_type, external_check_ref) pair refers to — but
 * ONLY when the pair identifies exactly one OPEN check. FPA-09 M2: when
 * several tenants hold OPEN checks under the same ref, closing "the"
 * check would complete (and flip the table of) whichever row the UPDATE
 * happened to hit, so refuse to close any of them and log the ambiguity
 * for staff to resolve instead.
 */
async function applyCheckClosed(posType: PosType, checkRef: string): Promise<void> {
  const open = await findOpenChecks(posType, checkRef);
  if (open.length === 0) return;
  if (open.length > 1) {
    console.error(
      `[webhooks] FPA-09 M2: ambiguous ${posType} check ref ${checkRef}: ${open.length} OPEN checks across tenants match; refusing to close any`,
    );
    return;
  }
  await closeCheckById(open[0].id);
}

/**
 * D-5: a generic "check updated" webhook event is NOT proof of payment
 * (Clover's payload carries CRUD verbs, not order state). Re-fetch the
 * order from the POS and close only when the POS itself says CLOSED.
 */
async function applyCheckUpdated(posType: PosType, checkRef: string): Promise<void> {
  const c = await query<{ id: string; state: string }>(
    `SELECT id, state FROM checks WHERE pos_type = $1 AND external_check_ref = $2`,
    [posType, checkRef],
  );
  if (c.rowCount === 0 || c.rows[0].state !== 'OPEN') return;
  const ctx = await getCheckPos(c.rows[0].id);
  const detail = await ctx.adapter.getCheckDetail(checkRef, ctx.token);
  // F3-4: CLOSED alone is not proof of payment — adapters map any
  // non-open state to CLOSED (voided, refunded, in-progress...). Close
  // only when the POS also shows the bill fully settled.
  // FB2-C L6: <= 0, not === 0 — an overpaid check (remaining negative)
  // is settled too and must not be stranded open.
  if (detail.state === 'CLOSED' && detail.remainingCents <= 0) {
    await applyCheckClosed(posType, checkRef);
  }
}

/**
 * Apply one normalized check.closed event to our tables.
 * FPA-09 M2: a check.closed payload is a CLAIM, not proof — it gets the
 * same settlement re-verification as check.updated (applyCheckUpdated):
 * re-fetch the check detail through the adapter and close ONLY when the
 * POS shows the bill fully settled (remainingCents <= 0 — FB2-C L6:
 * an overpaid check is settled too). The close itself is tenant-scoped
 * via applyCheckClosed (exactly one OPEN row may match the ref, and
 * that row is closed by its id). Note applyCheckClosed is NOT dead
 * code (FB2-C L6 raised the question): applyCheckUpdated above calls
 * it after its own CLOSED + settled re-verification.
 */
async function applyVerifiedCheckClosed(posType: PosType, checkRef: string): Promise<void> {
  const open = await findOpenChecks(posType, checkRef);
  if (open.length === 0) return;
  if (open.length > 1) {
    // No single check to re-verify against — same refusal as the close.
    console.error(
      `[webhooks] FPA-09 M2: ambiguous ${posType} check ref ${checkRef}: ${open.length} OPEN checks across tenants match; refusing to close any`,
    );
    return;
  }
  const ctx = await getCheckPos(open[0].id);
  const detail = await ctx.adapter.getCheckDetail(ctx.checkRef, ctx.token);
  if (detail.remainingCents <= 0) {
    await closeCheckById(open[0].id);
  }
}

/**
 * Mark a table PAID + record the 'paid' event — but only when the table
 * has no OTHER open check: a stale closure must never flip a table that
 * has since been re-seated with a new party (F3-5).
 * v0.10.5 (C3-6-2): the guard used to be a separate read followed by an
 * unconditional UPDATE — a link-check landing between them still flipped
 * the table under a live check. The flip is now a single conditional
 * statement (the reconcile.ts F2-9 shape); the event is written only
 * when the flip actually lands. By the time this runs, the closing check
 * itself is COMPLETED, so NOT EXISTS (OPEN) covers "other" checks too.
 */
async function flipTablePaid(tableId: string, checkId: string): Promise<void> {
  const tu = await query(
    `UPDATE tables SET state='PAID' WHERE id=$1 AND state IN ('SEATED','PAYING')
     AND NOT EXISTS (SELECT 1 FROM checks WHERE table_id = $1 AND state = 'OPEN')`,
    [tableId],
  );
  if ((tu.rowCount ?? 0) === 0) return;
  await query(`INSERT INTO events(id, table_id, check_id, type) VALUES($1,$2,$3,'paid')`, [
    randomUUID(),
    tableId,
    checkId,
  ]);
}

export async function webhookRoutes(app: FastifyInstance) {
  // ---- Square (verified, unchanged) ----
  app.post(WEBHOOK_PATH, async (req, reply) => {
    const raw = ((req as unknown as { rawBody?: string }).rawBody ?? '');
    const signature = (req.headers['x-square-hmacsha256-signature'] as string) ?? '';

    if (config.squareWebhookKey) {
      if (!verifySquareWebhook(raw, signature, webhookNotificationUrl())) {
        req.log.warn('webhook rejected: invalid signature');
        return reply.code(401).send({ error: 'invalid webhook signature' });
      }
    } else if (config.isProd) {
      // Unreachable in practice (boot is refused), kept as a second lock.
      req.log.error('webhook rejected: SQUARE_WEBHOOK_SIGNATURE_KEY is not configured');
      return reply.code(503).send({ error: 'webhook verification is not configured' });
    } else {
      const msg = '[smart-table] !!! UNVERIFIED WEBHOOK accepted: SQUARE_WEBHOOK_SIGNATURE_KEY is empty (non-production only) !!!';
      console.warn(msg);
      req.log.warn(msg);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const evt = req.body as any;
    const eventId: string | undefined = evt?.event_id;
    if (!eventId) return { ok: true, skipped: 'no event_id' };

    const ins = await query(
      `INSERT INTO webhook_events(square_event_id, pos_type, type) VALUES ($1,'square',$2)
       ON CONFLICT DO NOTHING RETURNING square_event_id`,
      [eventId, evt.type ?? null],
    );
    // rows.length, not rowCount: pg-mem misreports rowCount for ON CONFLICT DO NOTHING
    // on UNIQUE targets; RETURNING is portable on both pg-mem and real Postgres.
    if (ins.rows.length === 0) return { ok: true, deduped: true };

    // v0.6.4: if processing throws, remove the dedupe row before rethrowing —
    // the 500 makes Square retry, and the retry must not be deduped away
    // (previously the row was inserted first and a failure lost the event).
    try {
      if (evt.type === 'order.updated') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const order = evt.data?.object?.order as any;
        if (order?.id && order.state === 'COMPLETED') {
          // F3-5: same transition guard as applyCheckClosed — repeated or
          // late COMPLETED events for an old order are inert.
          const c = await query(
            `UPDATE checks SET state='COMPLETED' WHERE square_order_id=$1 AND state <> 'COMPLETED' RETURNING id, table_id`,
            [order.id],
          );
          if (c.rowCount > 0 && c.rows[0].table_id) {
            await flipTablePaid(c.rows[0].table_id, c.rows[0].id);
          }
        }
      } else if (evt.type === 'refund.updated' || evt.type === 'refund.created') {
        // F3-11 (partial): a refund completed in the Square dashboard used
        // to be silently dropped. Flag it for staff review as a service
        // alert; money rows and fee reversal stay with the refund
        // reconciliation work (F1-11) — nothing is auto-adjusted here.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const refund = evt.data?.object?.refund as any;
        if (refund?.payment_id && String(refund?.status ?? '').toUpperCase() === 'COMPLETED') {
          const pay = await query(
            `SELECT c.id AS check_id, c.table_id, c.location_id FROM payments p JOIN checks c ON c.id = p.check_id WHERE p.square_payment_id = $1`,
            [refund.payment_id],
          );
          if (pay.rowCount > 0 && pay.rows[0].table_id) {
            await raiseServiceAlert({
              locationId: pay.rows[0].location_id,
              tableId: pay.rows[0].table_id,
              checkId: pay.rows[0].check_id,
              kind: 'external_refund',
              comment: `Refund completed in Square (refund ${String(refund.id ?? '')}) — review this payment; the commission is not auto-reversed.`,
            });
          }
        }
      } else if (evt.type === 'payment.updated') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const p = evt.data?.object?.payment as any;
        const mapped = p?.id ? mapSquarePaymentStatus(p.status) : null;
        if (p?.id && mapped) {
          // v0.10.2 (C3-3-4): the status guard lives IN the UPDATE now
          // (compare-and-set). The previous read-compare-write could
          // regress a row a concurrent payCheck had just advanced:
          // the webhook read AUTHORIZED, payCheck wrote COMPLETED,
          // then the webhook's unconditional UPDATE wrote a stale
          // lower-rank status over it. Only PENDING can move to
          // AUTHORIZED, and only PENDING/AUTHORIZED to COMPLETED —
          // forward-only, enforced atomically by the WHERE clause.
          if (mapped === 'COMPLETED') {
            await query(
              `UPDATE payments SET status='COMPLETED' WHERE square_payment_id=$1 AND status IN ('PENDING','AUTHORIZED')`,
              [p.id],
            );
          } else {
            await query(
              `UPDATE payments SET status='AUTHORIZED' WHERE square_payment_id=$1 AND status='PENDING'`,
              [p.id],
            );
          }
        }
      }
    } catch (e) {
      await query(`DELETE FROM webhook_events WHERE square_event_id=$1`, [eventId]).catch(() => undefined);
      throw e;
    }
    return { ok: true };
  });

  // ---- Generic handler for every other POS ----
  app.post('/api/webhooks/:posType', async (req, reply) => {
    let posType: PosType;
    try {
      posType = assertPosType((req.params as { posType: string }).posType);
    } catch {
      return reply.code(404).send({ error: 'unknown POS' });
    }
    if (posType === 'square') {
      return reply.code(404).send({ error: 'use /api/webhooks/square for Square' });
    }
    // D-13: an unimplemented POS type throws a plain Error out of
    // getAdapter — that must be a 404 to the (unauthenticated) caller,
    // never a 500.
    let adapter;
    try {
      adapter = getAdapter(posType);
    } catch {
      return reply.code(404).send({ error: 'POS not supported' });
    }
    const raw = ((req as unknown as { rawBody?: string }).rawBody ?? '');

    let events;
    try {
      events = await adapter.parseWebhookEvent({
        headers: req.headers as Record<string, string | string[] | undefined>,
        rawBody: raw,
        body: req.body,
        notificationUrl: `${config.appUrl.replace(/\/+$/, '')}/api/webhooks/${posType}`,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // F3-13: every failure used to be a 401 'invalid webhook signature' —
      // a missing secret or an unparseable payload was indistinguishable
      // from an attack, and providers may disable endpoints that keep
      // failing. 503 = our misconfiguration, 401 = verification failure,
      // 400 = malformed payload.
      const status = /not configured|is not set|not implemented/i.test(msg)
        ? 503
        : /signature|invalid .* key|hmac/i.test(msg)
          ? 401
          : 400;
      req.log.warn(`webhook rejected for ${posType} (${status}): ${msg}`);
      return reply.code(status).send({
        error:
          status === 401
            ? 'invalid webhook signature'
            : status === 503
              ? 'webhook verification is not configured'
              : 'malformed webhook payload',
      });
    }

    let applied = 0;
    for (const e of events) {
      if (!e.eventId) continue;
      const ins = await query(
        `INSERT INTO webhook_events(square_event_id, pos_type, type) VALUES ($1,$2,$3)
         ON CONFLICT DO NOTHING RETURNING square_event_id`,
        [`${posType}:${e.eventId}`, posType, e.rawType],
      );
      if (ins.rows.length === 0) continue; // deduped
      if (e.type === 'check.closed' && e.checkId) {
        try {
          // FPA-09 M2: never close on the payload alone — re-verify
          // settlement with the POS first (applyVerifiedCheckClosed).
          await applyVerifiedCheckClosed(posType, e.checkId);
        } catch (err) {
          // Same rule as the Square handler: a failed apply must not stay
          // deduped — remove the row so the provider's retry reprocesses it.
          await query(`DELETE FROM webhook_events WHERE square_event_id=$1`, [`${posType}:${e.eventId}`]).catch(
            () => undefined,
          );
          throw err;
        }
        applied++;
      }
      if (e.type === 'check.updated' && e.checkId) {
        // D-5: never trust the payload for closure — re-fetch and decide.
        try {
          await applyCheckUpdated(posType, e.checkId);
        } catch (err) {
          await query(`DELETE FROM webhook_events WHERE square_event_id=$1`, [`${posType}:${e.eventId}`]).catch(
            () => undefined,
          );
          throw err;
        }
        applied++;
      }
      // payment.recorded is reconciled via the payments table + the
      // reconciliation job.
    }
    return { ok: true, applied };
  });
}
