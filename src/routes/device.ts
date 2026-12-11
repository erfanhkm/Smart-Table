// Device API (v0.7): STT-101 tabletop terminals.
//
// Pairing: the portal generates a single-use 8-digit claim code for a table
// (10-minute expiry, stored hashed). The device exchanges it for its own
// bearer token (hashed at rest, same standard as portal tokens) and receives
// the table's QR token so it can render the guest QR locally, offline.
// Re-pairing a table revokes the previous unit.
//
// Device surface (bearer = device token):
//   POST /api/device/claim            (no auth — the code IS the credential)
//   GET  /api/device/state            table/check/service state + pending print job ids
//   POST /api/device/call             physical service button -> waiter-call event
//   GET  /api/device/print-jobs       pending jobs (server-formatted receipt lines)
//   POST /api/device/print-jobs/:id/ack
//   POST /api/device/heartbeat        firmware / battery / paper health
//
// Portal surface (staff auth, tenant-scoped like every portal route):
//   POST /api/portal/devices/claim-code   { table_id } -> { code, expires_at }
//   GET  /api/portal/devices              health list for the location
//   POST /api/portal/devices/:id/revoke
//   POST /api/tables/:id/print-job        { lines[] } -> { job_id }
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { createHmac, randomBytes, randomInt, randomUUID } from 'node:crypto';
import { query, withTx } from '../db.js';
import { badRequest, conflict, httpError, notFound } from '../http.js';
import { getLocationTier } from '../services/billing.js';
import { WAITER_CALL_MAX_AGE_MS } from '../services/floor.js';
import { assertPortalLocation, extractBearer, requirePortalRole, scopedLocationId, staffOnly } from '../auth.js';
import { hashToken } from './portal.js';
import { raiseServiceAlert } from '../services/alerts.js';
import { rateLimit } from '../rate-limit.js';
import { config } from '../config.js';
import { logAudit } from '../services/audit.js';
import { sanitizePrintLines } from '../services/receiptLines.js';

// v0.8.14 (F11-1): claim codes are 8 digits (~27 bits) — a plain SHA-256 of
// the code is a dictionary waiting to be enumerated offline. Store them
// HMAC-keyed with the deployment's encryption key instead, so a database
// copy alone reveals nothing. v0.10.10 (C3-10, KEY QUESTION): the legacy
// SHA-256 fallback is RETIRED — codes live 10 minutes, every code minted
// since v0.8.14 is HMAC-stored (grep-verified: the mint route below is the
// only INSERT INTO device_claim_codes in the codebase), and keeping the
// fallback doubled the claim path's database work on every failed guess.
// hashToken (SHA-256) remains correct for high-entropy device/portal
// bearer tokens; it is no longer accepted for claim codes. And the key
// derivation fails CLOSED: a malformed ENCRYPTION_KEY throws here instead
// of silently deriving a weaker key from the staff token (assertSafeConfig
// already refuses production boot in that state).
function claimCodeKey(): Buffer {
  if (!/^[0-9a-fA-F]{64}$/.test(config.encryptionKeyHex)) {
    throw new Error('ENCRYPTION_KEY must be exactly 64 hex characters to hash claim codes');
  }
  return Buffer.from(config.encryptionKeyHex, 'hex');
}

export function hashClaimCode(code: string): string {
  return createHmac('sha256', claimCodeKey()).update(`stt101-claim-code:${code}`, 'utf8').digest('hex');
}

// v0.8.14 (F11-1): the claim endpoint is the one unauthenticated
// credential-issuing surface. Give it a dedicated per-IP budget sized to
// the code lifetime — pairing is a rare staff action, so 15 attempts per
// 10 minutes is generous for humans and useless for enumeration. The
// generic limiter counts successes too, which is correct here: a minted
// code is single-use, so a successful claim needs no follow-up attempts.
const claimLimiter = rateLimit({ name: 'device-claim', windowMs: 10 * 60_000, max: 15 });

// v0.10.10 (C3-10 M-4): a global claim-attempt ceiling behind the per-IP
// budget — a distributed guesser rotating source IPs should still hit a
// wall. The per-IP limiter already keys through the shared normalizeIp
// (IPv6 sources bucket by /64, F5-5); this second limiter composes with
// the same core using a constant key. 300 attempts per 10 minutes across
// every source is far above any legitimate install day and far below
// useful enumeration of a 10-minute, single-use code space.
const claimGlobalLimiter = rateLimit({
  name: 'device-claim-global',
  windowMs: 10 * 60_000,
  max: 300,
  key: () => 'all',
});

// v0.9.0: the Starter tier is printed QR codes only — no STT-101 device,
// so pairing is refused for starter locations (both minting a claim code
// and redeeming one), with a distinct 403 code the portal/firmware can
// tell apart from a bad code.
async function assertDevicesIncluded(locationId: string): Promise<void> {
  if ((await getLocationTier(locationId)) === 'starter') {
    throw httpError(403, 'table devices are not included in the Starter plan', 'devices_not_included');
  }
}

// v0.8.14 (F11-3/F11-4): print-queue bounds. A device pulls at most 20 jobs
// per fetch, so more than 20 active (pending+sent) jobs per device is a
// runaway queue, not a backlog; and a job nobody collected within 15
// minutes is a stale receipt — it must never print hours later.
export const MAX_ACTIVE_PRINT_JOBS = 20;
const PRINT_JOB_TTL_MS = 15 * 60_000;

export async function countActivePrintJobs(deviceId: string): Promise<number> {
  const r = await query<{ n: number }>(
    `SELECT COUNT(*)::int AS n FROM print_jobs WHERE device_id = $1 AND status IN ('pending','sent')`,
    [deviceId],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/** Minimal query-runner shape shared by the pool and a tx client. */
type QueryRunner = (
  text: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount: number }>;

const poolRunner: QueryRunner = async (text, params) => {
  const r = await query(text, params);
  return { rows: r.rows as unknown[], rowCount: r.rowCount ?? 0 };
};

function txRunner(client: { query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> }): QueryRunner {
  return async (text, params) => {
    const r = await client.query(text, params);
    return { rows: r.rows, rowCount: r.rowCount ?? 0 };
  };
}

/**
 * v0.10.10 (C3-10 M-2): release the receipt_printed_at claim of every
 * payment whose print job just failed. A job that can never print must
 * not keep the payment's one-print claim (migration 024) — the guest is
 * allowed to ask for the receipt again. Jobs without a payment link
 * (staff prints, pre-035 jobs) release nothing.
 */
async function releasePrintClaims(run: QueryRunner, paymentIds: (string | null)[]): Promise<void> {
  const ids = [...new Set(paymentIds.filter((x): x is string => typeof x === 'string' && x.length > 0))];
  if (ids.length === 0) return;
  const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
  await run(`UPDATE payments SET receipt_printed_at = NULL WHERE id IN (${placeholders})`, ids);
}

/**
 * Fail all of a device's active jobs with `error`, releasing the linked
 * payments' print claims (M-2). Runs on whatever runner the caller holds
 * so the claim replacement path can do it inside the pairing transaction
 * (M-3): if the pairing later fails, the cancellation rolls back too.
 */
async function failActivePrintJobs(run: QueryRunner, deviceId: string, error: string): Promise<void> {
  const r = await run(
    `UPDATE print_jobs SET status = 'failed', error = $2
     WHERE device_id = $1 AND status IN ('pending','sent') RETURNING payment_id`,
    [deviceId, error],
  );
  await releasePrintClaims(run, (r.rows as { payment_id: string | null }[]).map((x) => x.payment_id));
}

/** Fail (server-side) any of the device's active jobs older than the TTL. */
export async function expireStalePrintJobs(deviceId: string): Promise<void> {
  const r = await query<{ payment_id: string | null }>(
    `UPDATE print_jobs SET status = 'failed', error = 'expired before printing'
     WHERE device_id = $1 AND status IN ('pending','sent') AND created_at < $2
     RETURNING payment_id`,
    [deviceId, new Date(Date.now() - PRINT_JOB_TTL_MS)],
  );
  // M-2: an expired job releases its payment's print claim too.
  await releasePrintClaims(poolRunner, r.rows.map((x) => x.payment_id));
}

/**
 * FPA-07 M2: background expiry sweep. Poll-time expiry alone meant a stale
 * job sat 'pending' (and its payment kept its one-print claim, M-2) until
 * the device happened to poll again — a powered-off unit's jobs never
 * expired at all. This sweeps every device with stale active jobs;
 * registered on a 5-minute interval in deviceRoutes below, gated like the
 * sweeps in src/index.ts. Returns how many devices had jobs expired.
 */
export async function runPrintJobExpirySweep(): Promise<number> {
  const stale = await query<{ device_id: string }>(
    `SELECT DISTINCT device_id FROM print_jobs
     WHERE status IN ('pending','sent') AND created_at < $1`,
    [new Date(Date.now() - PRINT_JOB_TTL_MS)],
  );
  for (const row of stale.rows) {
    await expireStalePrintJobs(row.device_id);
  }
  return stale.rows.length;
}

// FPA-07 M2: the sweep is registered once per process, not once per
// deviceRoutes() call (tests and hot reloads build more than one app).
let printSweepRegistered = false;

function isUniqueViolation(e: unknown): boolean {
  const err = e as { code?: unknown; message?: unknown } | null;
  if (!err) return false;
  if (err.code === '23505') return true;
  return typeof err.message === 'string' && /unique constraint|duplicate key/i.test(err.message);
}

interface DeviceIdentity {
  id: string;
  location_id: string;
  table_id: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Set when the caller authenticated with a paired device token. */
    device?: DeviceIdentity;
  }
}

async function requireDevice(req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
  const token = extractBearer(req.headers.authorization);
  if (token) {
    const r = await query<{ id: string; location_id: string; table_id: string }>(
      `SELECT id, location_id, table_id FROM devices WHERE token_hash = $1 AND revoked_at IS NULL`,
      [hashToken(token)],
    );
    if (r.rowCount > 0) {
      req.device = r.rows[0];
      return undefined;
    }
  }
  req.log.warn({ path: req.url.split('?')[0], ip: req.ip }, 'device auth failed');
  return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'unauthorized' });
}

const deviceOnly = { onRequest: requireDevice };

function device(req: FastifyRequest): DeviceIdentity {
  // Guaranteed by the deviceOnly onRequest hook on every route that calls this.
  return req.device as DeviceIdentity;
}

/**
 * Same Service Recovery rule as the guest button: 3+ calls in 10 minutes
 * means the guest feels ignored — raise an alert (deduped while open).
 * v0.10.10 (C3-10 L-9): a failure here must not fail the request or lose
 * the call — the event is already durably inserted and the state poll
 * keeps showing the pending call; the error is logged, and a later press
 * (including a deduped one) re-drives this check.
 */
async function maybeRaiseRepeatAlert(req: FastifyRequest, d: DeviceIdentity): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - 10 * 60 * 1000);
    const recent = await query<{ n: number }>(
      `SELECT COUNT(*) AS n FROM events WHERE table_id = $1 AND type = 'call_waiter' AND created_at > $2`,
      [d.table_id, cutoff],
    );
    if (Number(recent.rows[0]?.n ?? 0) >= 3) {
      await raiseServiceAlert({ locationId: d.location_id, tableId: d.table_id, kind: 'waiter_repeat' });
    }
  } catch (e) {
    req.log.error({ err: e, table_id: d.table_id }, 'waiter repeat alert failed; call event remains recorded');
  }
}

export async function deviceRoutes(app: FastifyInstance) {
  // FPA-07 M2: background print-job expiry sweep — every 5 minutes, gated
  // the same way src/index.ts gates its sweeps (background jobs on, not
  // the pg-mem test DB); the poll-time expiry calls below stay as the
  // per-device fast path.
  if (!printSweepRegistered && config.backgroundJobs && !config.usePgMem) {
    printSweepRegistered = true;
    const sweep = setInterval(() => {
      void runPrintJobExpirySweep().catch((e) => app.log.error(e, '[device] print-job expiry sweep failed'));
    }, 5 * 60_000);
    sweep.unref();
  }

  // ---- Pairing -------------------------------------------------------------
  // v0.8.14 (F11-1/F11-2): one generic error for unknown / used / expired —
  // distinguishable answers would confirm a probed code exists. The code is
  // consumed by ONE conditional UPDATE (unused + unexpired in the
  // predicate), so a racing second claim finds nothing; revoke + insert
  // then run in a single transaction with the partial unique index as the
  // race arbiter.
  // v0.10.4 (C3-5-4): bodyLimit on the route itself — unlike the
  // Content-Length hook in index.ts, Fastify enforces this during body
  // parsing, so chunked bodies are capped too. This is the one
  // unauthenticated write route on the device surface; its real payload
  // is a single 8-digit code.
  app.post('/api/device/claim', { preHandler: [claimLimiter, claimGlobalLimiter], bodyLimit: 65_536 }, async (req, reply) => {
    // v0.10.10 (C3-10 L-11): the claim response carries a fresh bearer
    // token — pin no-store on the route itself (the global /api/ onSend
    // hook sets it too; this response must never rely on one layer).
    reply.header('Cache-Control', 'no-store');
    const { code } = (req.body ?? {}) as { code?: unknown };
    if (typeof code !== 'string' || !/^\d{8}$/.test(code)) {
      throw badRequest('claim code is required (8 digits)');
    }
    // v0.9.0: a live code belonging to a Starter location is refused
    // BEFORE it is consumed — Starter has no devices to pair. Unknown /
    // used / expired codes fall through to the generic error below (the
    // tier check must not become a code-existence oracle). v0.10.10
    // (C3-10): the legacy SHA-256 hash is no longer consulted anywhere on
    // this path (see claimCodeKey) — one HMAC lookup only.
    const codeHash = hashClaimCode(code);
    const live = await query<{ location_id: string; table_id: string }>(
      `SELECT location_id, table_id FROM device_claim_codes
       WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()`,
      [codeHash],
    );
    if (live.rowCount > 0) await assertDevicesIncluded(live.rows[0].location_id);

    // v0.10.10 (C3-10 L-5 + M-3): consumption, the table lookup, the old
    // unit's job cancellation, its revocation and the new device insert
    // all run on ONE transaction client. Previously the code was consumed
    // on the pool BEFORE the pairing transaction opened, so any later
    // failure (table gone, insert error) burned a single-use code for a
    // pairing that never happened; and the replaced unit's queued jobs
    // were left live-looking on a device that would never fetch again.
    // A throw anywhere below rolls the consumption back with the rest.
    const token = randomBytes(32).toString('hex');
    const id = randomUUID();
    let cc: { location_id: string; table_id: string } | undefined;
    let table: { id: string; name: string; qr_token: string } | undefined;
    let replacedDeviceIds: string[] = [];
    try {
      await withTx(async (client) => {
        const run = txRunner(client);
        // The table lookup runs BEFORE the consume on purpose: the one
        // foreseeable pairing failure (table deleted after minting) must
        // not burn the code even in an environment whose transaction
        // rollback is best-effort. Unknown codes skip it entirely — the
        // consume below finds nothing and the answer stays generic.
        if (live.rowCount > 0) {
          const t = await client.query<{ id: string; name: string; qr_token: string }>(
            `SELECT id, name, qr_token FROM tables WHERE id = $1`,
            [live.rows[0].table_id],
          );
          if (t.rowCount === 0) throw badRequest('table no longer exists');
          table = t.rows[0];
        }

        const consumed = await client.query<{ location_id: string; table_id: string }>(
          `UPDATE device_claim_codes SET used_at = now()
           WHERE code_hash = $1 AND used_at IS NULL AND expires_at > now()
           RETURNING location_id, table_id`,
          [codeHash],
        );
        if (consumed.rowCount === 0) return; // handled as generic error below
        cc = consumed.rows[0];
        if (!table) {
          // The code turned live between the pre-check and the consume
          // (a mint racing this claim): resolve the table now; a miss
          // aborts the transaction, rolling the consumption back.
          const t = await client.query<{ id: string; name: string; qr_token: string }>(
            `SELECT id, name, qr_token FROM tables WHERE id = $1`,
            [cc.table_id],
          );
          if (t.rowCount === 0) throw badRequest('table no longer exists');
          table = t.rows[0];
        }

        // M-3: cancel the replaced unit's queued jobs (releasing their
        // payments' print claims per M-2) before revoking it.
        const old = await client.query<{ id: string }>(
          `SELECT id FROM devices WHERE table_id = $1 AND revoked_at IS NULL`,
          [cc.table_id],
        );
        replacedDeviceIds = old.rows.map((d) => d.id);
        for (const oldId of replacedDeviceIds) {
          await failActivePrintJobs(run, oldId, 'device replaced');
        }
        await client.query(`UPDATE devices SET revoked_at = now() WHERE table_id = $1 AND revoked_at IS NULL`, [
          cc.table_id,
        ]);
        await client.query(`INSERT INTO devices(id, location_id, table_id, token_hash) VALUES ($1,$2,$3,$4)`, [
          id,
          cc.location_id,
          cc.table_id,
          hashToken(token),
        ]);
      });
    } catch (e) {
      // A pairing that failed after the consume UPDATE must not burn the
      // code: withTx has already rolled the transaction back; surface
      // the original error.
      throw e;
    }
    if (!cc || !table) {
      req.log.warn({ ip: req.ip }, 'device claim failed');
      throw badRequest('invalid claim code');
    }
    // v0.8.14 (F11-5): pairing is a credential-issuing event — audit it
    // like the staff surfaces (best-effort, never blocks the pairing).
    // v0.10.10 (C3-10 L-8): the implicit re-pair revocation is audited
    // too — until now a replaced unit vanished from the record with no
    // device.revoked line of its own.
    for (const oldId of replacedDeviceIds) {
      await logAudit({
        actorType: 'system',
        ip: req.ip,
        action: 'device.revoked',
        locationId: cc.location_id,
        target: oldId,
        detail: 'implicit re-pair: device replaced',
      });
    }
    await logAudit({
      actorType: 'system',
      ip: req.ip,
      action: 'device.paired',
      locationId: cc.location_id,
      target: id,
      detail: `table ${cc.table_id}`,
    });
    return {
      device_token: token,
      device_id: id,
      table: { id: table.id, name: table.name },
      table_token: table.qr_token,
    };
  });

  // ---- State ---------------------------------------------------------------
  app.get('/api/device/state', deviceOnly, async (req) => {
    const d = device(req);
    // v0.8.14 (F11-6): last_seen is a freshness signal for the portal, not
    // a per-poll write — at a 5s poll per device the unconditional UPDATE
    // was pure write load. Refresh at most every 30s.
    await query(`UPDATE devices SET last_seen_at = now() WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < $2)`, [
      d.id,
      new Date(Date.now() - 30_000),
    ]);

    const t = await query<{ name: string; state: string; qr_token: string }>(
      `SELECT name, state, qr_token FROM tables WHERE id = $1`,
      [d.table_id],
    );
    const table = t.rows[0];

    const open = await query(
      `SELECT id FROM checks WHERE table_id = $1 AND state = 'OPEN' ORDER BY created_at DESC LIMIT 1`,
      [d.table_id],
    );
    let checkState = 'none';
    if (open.rowCount > 0) {
      checkState = 'awaiting_payment';
    } else {
      // Paid window: the table's newest settled payment on a completed check
      // within the last 60s drives the green "paid" LED state. v0.8.14
      // (F11-6): the scan is bounded to the last 5 minutes of payments —
      // the MAX() previously walked the table's entire payment history on
      // every 5s poll; the 60s decision window is unchanged.
      const paid = await query<{ last_paid: string | null }>(
        `SELECT MAX(p.created_at) AS last_paid FROM payments p JOIN checks c ON c.id = p.check_id
         WHERE c.table_id = $1 AND c.state = 'COMPLETED' AND p.status IN ('AUTHORIZED','COMPLETED')
           AND p.created_at > $2`,
        [d.table_id, new Date(Date.now() - 5 * 60_000)],
      );
      const lp = paid.rows[0]?.last_paid ? new Date(paid.rows[0].last_paid).getTime() : 0;
      if (lp && Date.now() - lp < 60_000) checkState = 'paid';
    }

    const ev = await query<{ type: string; created_at: string }>(
      `SELECT type, created_at FROM events WHERE table_id = $1 AND type IN ('call_waiter','waiter_ack')
       ORDER BY created_at DESC LIMIT 1`,
      [d.table_id],
    );
    let serviceState = 'none';
    if (ev.rowCount > 0) {
      // FPA-07 M1: a call_waiter older than WAITER_CALL_MAX_AGE_MS (4h, the
      // shared constant in floor.ts) is expired — it no longer reports
      // 'pending', or a stale call lit the device forever.
      if (ev.rows[0].type === 'call_waiter') {
        if (Date.now() - new Date(ev.rows[0].created_at).getTime() < WAITER_CALL_MAX_AGE_MS) serviceState = 'pending';
      } else if (Date.now() - new Date(ev.rows[0].created_at).getTime() < 20_000) serviceState = 'acked';
    }

    // v0.8.14 (F11-4): never advertise a job the fetch path would refuse
    // as expired.
    await expireStalePrintJobs(d.id);
    const jobs = await query<{ id: string }>(
      `SELECT id FROM print_jobs WHERE device_id = $1 AND status IN ('pending','sent')
       ORDER BY created_at ASC LIMIT 20`,
      [d.id],
    );
    return {
      table: { id: d.table_id, name: table?.name ?? null },
      // v0.8.14 (F11-7): the CURRENT table token, additively — the device
      // received it once at claim time, so after a staff QR rotation it
      // kept rendering the dead code. A future firmware can refresh its
      // QR from this field; current firmware ignores unknown fields.
      table_token: table?.qr_token ?? null,
      table_status: (table?.state ?? 'FREE').toLowerCase(),
      check_state: checkState,
      service_state: serviceState,
      print_jobs: jobs.rows.map((j) => j.id),
      server_time: new Date().toISOString(),
    };
  });

  // ---- Service button --------------------------------------------------------
  app.post('/api/device/call', deviceOnly, async (req) => {
    const d = device(req);
    // C3-2-4(c): tier is enforced at USE time, not only at pairing — a
    // device paired on Base keeps its token after a downgrade to
    // Starter, and the waiter-call button is a Base feature. (The
    // downgrade device-REVOCATION policy itself is a product decision,
    // deferred; state polling stays available so the unit keeps
    // showing its table/QR instead of error-looping.)
    await assertDevicesIncluded(d.location_id);
    // Button-bounce guard: a press within 20s of the previous call is the
    // same press, not a new request — UNLESS a waiter_ack landed after
    // that call (C3-10 L-9): an acknowledged call starts a fresh service
    // cycle, so a quick follow-up press is a NEW request, not bounce.
    // The dedupe therefore looks at the newest of the two event types,
    // exactly like the state poll does.
    const last = await query<{ type: string; created_at: string }>(
      `SELECT type, created_at FROM events WHERE table_id = $1 AND type IN ('call_waiter','waiter_ack')
       ORDER BY created_at DESC LIMIT 1`,
      [d.table_id],
    );
    if (
      last.rowCount > 0 &&
      last.rows[0].type === 'call_waiter' &&
      Date.now() - new Date(last.rows[0].created_at).getTime() < 20_000
    ) {
      // A deduped press still re-drives the repeat-call alert below: if
      // the press that crossed the threshold failed to raise it, this
      // press is the recovery path instead of a dead end.
      await maybeRaiseRepeatAlert(req, d);
      return { ok: true, deduped: true };
    }
    await query(`INSERT INTO events(id, table_id, type) VALUES ($1,$2,'call_waiter')`, [randomUUID(), d.table_id]);
    await maybeRaiseRepeatAlert(req, d);
    return { ok: true };
  });

  // ---- Print jobs ------------------------------------------------------------
  app.get('/api/device/print-jobs', deviceOnly, async (req) => {
    const d = device(req);
    // C3-2-4(c): receipt printing is a Base feature — a paired device
    // on a location downgraded to Starter must not keep pulling jobs.
    await assertDevicesIncluded(d.location_id);
    // v0.8.14 (F11-4): jobs nobody collected within the TTL fail
    // server-side instead of printing whenever the device returns.
    await expireStalePrintJobs(d.id);
    const r = await query<{ id: string; lines: string; check_id: string | null; created_at: string }>(
      `SELECT id, lines, check_id, created_at FROM print_jobs
       WHERE device_id = $1 AND status IN ('pending','sent') ORDER BY created_at ASC LIMIT 20`,
      [d.id],
    );
    // At-least-once delivery: jobs stay visible until acked; fetched
    // 'pending' jobs are marked 'sent' so the portal can tell them apart.
    // v0.8.14 (F11-4): mark ONLY the rows this fetch actually returned —
    // the old bulk update also flipped rows beyond the LIMIT.
    if (r.rowCount > 0) {
      const ids = r.rows.map((j) => j.id);
      const placeholders = ids.map((_, i) => `$${i + 2}`).join(',');
      await query(`UPDATE print_jobs SET status = 'sent' WHERE device_id = $1 AND status = 'pending' AND id IN (${placeholders})`, [
        d.id,
        ...ids,
      ]);
    }
    return {
      jobs: r.rows.map((j) => {
        let lines: string[] = [];
        try {
          const parsed = JSON.parse(j.lines) as unknown;
          if (Array.isArray(parsed)) lines = parsed.filter((x): x is string => typeof x === 'string');
        } catch { /* a malformed job prints nothing rather than garbage */ }
        return { id: j.id, lines, check_id: j.check_id, created_at: j.created_at };
      }),
    };
  });

  app.post('/api/device/print-jobs/:id/ack', deviceOnly, async (req) => {
    const d = device(req);
    const jobId = (req.params as { id: string }).id;
    const { status, error } = (req.body ?? {}) as { status?: unknown; error?: unknown };
    if (status !== 'done' && status !== 'failed') throw badRequest("status must be 'done' or 'failed'");
    // v0.8.14 (F11-4): the transition is constrained to the job's live
    // states in the UPDATE itself — the old select-then-update let a
    // re-ack silently overwrite a terminal state (done -> failed).
    const r = await query<{ payment_id: string | null }>(
      `UPDATE print_jobs SET status = $1, error = $2, acked_at = now()
       WHERE id = $3 AND device_id = $4 AND status IN ('pending','sent') RETURNING payment_id`,
      [status, typeof error === 'string' ? error.slice(0, 200) : null, jobId, d.id],
    );
    if (r.rowCount === 0) {
      const exists = await query<{ status: string }>(
        `SELECT status FROM print_jobs WHERE id = $1 AND device_id = $2`,
        [jobId, d.id],
      );
      if (exists.rowCount === 0) throw notFound('print job not found');
      // v0.10.10 (C3-10 H-1): a re-ack of the SAME terminal state is an
      // idempotent replay, not a conflict — a device (or a future
      // firmware with an ack retry queue) whose success response was
      // lost must be able to confirm the outcome without a 409. Only a
      // CONFLICTING transition (done -> failed, failed -> done) is a
      // 409. The added `replayed` field is additive; v0.2.0 firmware
      // only checks for HTTP 200.
      if (exists.rows[0].status === status) return { ok: true, replayed: true };
      throw conflict('print job already finalized');
    }
    // C3-10 M-2: a job acked 'failed' releases its payment's print claim.
    if (status === 'failed') {
      await releasePrintClaims(poolRunner, [r.rows[0].payment_id]);
    }
    return { ok: true };
  });

  // ---- Heartbeat ---------------------------------------------------------------
  app.post('/api/device/heartbeat', deviceOnly, async (req) => {
    const d = device(req);
    const b = (req.body ?? {}) as {
      fw_version?: unknown;
      battery_pct?: unknown;
      charging?: unknown;
      rssi?: unknown;
      paper_ok?: unknown;
      last_error?: unknown;
    };
    const fw = typeof b.fw_version === 'string' ? b.fw_version.slice(0, 32) : null;
    const battery =
      typeof b.battery_pct === 'number' && Number.isFinite(b.battery_pct)
        ? Math.max(0, Math.min(100, Math.round(b.battery_pct)))
        : null;
    const charging = typeof b.charging === 'boolean' ? b.charging : null;
    // v0.8.14 (F11 Low): RSSI is a dBm reading — clamp to the physical
    // range like battery_pct, so a garbage radio value can't poison the
    // registry (the firmware reports WiFi.RSSI(), roughly -30..-90).
    const rssi =
      typeof b.rssi === 'number' && Number.isFinite(b.rssi) ? Math.max(-100, Math.min(0, Math.round(b.rssi))) : null;
    const paperOk = typeof b.paper_ok === 'boolean' ? b.paper_ok : null;
    const lastError = typeof b.last_error === 'string' ? b.last_error.slice(0, 200) : null;
    // Partial heartbeats are normal: only overwrite fields the device sent.
    await query(
      `UPDATE devices SET last_seen_at = now(),
         fw_version = COALESCE($1, fw_version),
         battery_pct = COALESCE($2, battery_pct),
         charging = COALESCE($3, charging),
         rssi = COALESCE($4, rssi),
         paper_ok = COALESCE($5, paper_ok),
         last_error = COALESCE($6, last_error)
       WHERE id = $7`,
      [fw, battery, charging, rssi, paperOk, lastError, d.id],
    );
    return { ok: true };
  });

  // ---- Portal: pairing + registry ----------------------------------------------
  app.post('/api/portal/devices/claim-code', staffOnly, async (req) => {
    requirePortalRole(req, 'owner', 'manager');
    const { table_id } = (req.body ?? {}) as { table_id?: unknown };
    if (typeof table_id !== 'string' || !table_id) throw badRequest('table_id is required');
    const t = await query<{ id: string; location_id: string }>(`SELECT id, location_id FROM tables WHERE id = $1`, [table_id]);
    if (t.rowCount === 0) throw notFound('table not found');
    assertPortalLocation(req, t.rows[0].location_id);
    // v0.9.0: Starter locations cannot mint claim codes (no devices).
    await assertDevicesIncluded(t.rows[0].location_id);
    // One live code per table: a fresh code replaces any unused predecessor.
    await query(`DELETE FROM device_claim_codes WHERE table_id = $1 AND used_at IS NULL`, [table_id]);
    // v0.8.14 (F11 Low): used/expired code rows were never purged — sweep
    // anything a day past expiry opportunistically on mint.
    await query(`DELETE FROM device_claim_codes WHERE expires_at < now() - interval '1 day'`);
    const expires = new Date(Date.now() + 10 * 60 * 1000);
    // v0.8.14 (F11 Low): a generated code can collide with another table's
    // live code on the primary key — retry with a fresh code instead of
    // surfacing a 500 for an unlucky mint.
    let code = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      code = String(randomInt(0, 100_000_000)).padStart(8, '0');
      try {
        await query(
          `INSERT INTO device_claim_codes(code_hash, location_id, table_id, expires_at) VALUES ($1,$2,$3,$4)`,
          [hashClaimCode(code), t.rows[0].location_id, table_id, expires],
        );
        break;
      } catch (e) {
        if (!isUniqueViolation(e) || attempt === 2) throw e;
      }
    }
    // v0.10.10 (C3-10 L-8): minting is the credential-issuing half of
    // pairing and is now audited like the pairing itself. The code value
    // is NEVER logged — only its expiry.
    await logAudit({
      actorType: req.portalUser ? 'portal_user' : 'staff_token',
      actorId: req.portalUser?.id ?? null,
      role: req.portalUser?.role ?? null,
      ip: req.ip,
      action: 'device.claim_code_minted',
      locationId: t.rows[0].location_id,
      target: table_id,
      detail: `expires ${expires.toISOString()}`,
    });
    return { code, expires_at: expires.toISOString() };
  });

  app.get('/api/portal/devices', staffOnly, async (req) => {
    const { location_id } = req.query as { location_id?: string };
    const scopedId = scopedLocationId(req, location_id);
    const r = await query(
      `SELECT d.id, d.table_id, t.name AS table_name, d.label, d.fw_version, d.last_seen_at,
              d.battery_pct, d.charging, d.rssi, d.paper_ok, d.last_error, d.created_at
       FROM devices d JOIN tables t ON t.id = d.table_id
       WHERE d.location_id = $1 AND d.revoked_at IS NULL ORDER BY t.name`,
      [scopedId],
    );
    // v0.10.6 (C3-7 Low): the server's clock rides along — the portal
    // judges "online" (last seen < 90s ago) against THIS timestamp, not
    // the shared tablet's clock, whose skew flipped healthy devices to
    // "Offline" (and dead ones to "Online").
    return { devices: r.rows, now: new Date().toISOString() };
  });

  app.post('/api/portal/devices/:id/revoke', staffOnly, async (req) => {
    requirePortalRole(req, 'owner', 'manager');
    const id = (req.params as { id: string }).id;
    const r = await query<{ location_id: string }>(
      `SELECT location_id FROM devices WHERE id = $1 AND revoked_at IS NULL`,
      [id],
    );
    if (r.rowCount === 0) throw notFound('device not found');
    // v0.8.14 (F11 Low): a device belonging to another location answers
    // with the SAME 404 as a nonexistent one — the old path confirmed
    // the id exists via a differently-worded error.
    if (req.portalUser && req.portalUser.location_id !== r.rows[0].location_id) throw notFound('device not found');
    assertPortalLocation(req, r.rows[0].location_id);
    await query(`UPDATE devices SET revoked_at = now() WHERE id = $1`, [id]);
    // v0.8.14 (F11-4): a revoked unit never fetches again — cancel its
    // queued jobs instead of leaving live-looking work behind.
    // v0.10.10 (C3-10 M-2): cancelling releases the linked payments'
    // print claims, like every other job-failure path.
    await failActivePrintJobs(poolRunner, id, 'device revoked');
    // v0.8.14 (F11-5): revocation is a credential event — audit it.
    await logAudit({
      actorType: req.portalUser ? 'portal_user' : 'staff_token',
      actorId: req.portalUser?.id ?? null,
      role: req.portalUser?.role ?? null,
      ip: req.ip,
      action: 'device.revoked',
      locationId: r.rows[0].location_id,
      target: id,
    });
    return { ok: true };
  });

  // Staff-triggered print (receipt reprint / test print) for a table's device.
  app.post('/api/tables/:id/print-job', staffOnly, async (req) => {
    const tableId = (req.params as { id: string }).id;
    const { lines, idempotency_key } = (req.body ?? {}) as { lines?: unknown; idempotency_key?: unknown };
    if (
      !Array.isArray(lines) ||
      lines.length === 0 ||
      lines.length > 100 ||
      !lines.every((l) => typeof l === 'string' && l.length <= 80)
    ) {
      throw badRequest('lines must be 1-100 strings of at most 80 characters');
    }
    const idemKey =
      typeof idempotency_key === 'string' && idempotency_key.length > 0 && idempotency_key.length <= 80
        ? idempotency_key
        : null;
    const t = await query<{ id: string; location_id: string }>(`SELECT id, location_id FROM tables WHERE id = $1`, [tableId]);
    if (t.rowCount === 0) throw notFound('table not found');
    assertPortalLocation(req, t.rows[0].location_id);
    // C3-2-4(c): queueing a print for a Starter location is refused at
    // creation too (the device fetch path refuses as well) — printing
    // is not part of the Starter tier at any point in the chain.
    await assertDevicesIncluded(t.rows[0].location_id);
    const dev = await query<{ id: string }>(
      `SELECT id FROM devices WHERE table_id = $1 AND revoked_at IS NULL`,
      [tableId],
    );
    if (dev.rowCount === 0) throw badRequest('no paired device for this table');
    const deviceId = dev.rows[0].id;
    // v0.10.10 (C3-10 L-6): the lines are sanitized ONCE, up front — the
    // replay comparison below and the insert must see the same bytes.
    const cleanLines = sanitizePrintLines(lines);
    const linesJson = JSON.stringify(cleanLines);
    // v0.8.14 (F11-3): a retried request carrying the same idempotency key
    // replays the original job instead of queueing a duplicate receipt.
    // v0.10.10 (C3-10 L-6): …but only when the CONTENT matches. Reusing a
    // key with different lines used to silently return the first job —
    // the caller's receipt never printed and nobody could tell.
    if (idemKey) {
      const existing = await query<{ id: string; lines: string }>(
        `SELECT id, lines FROM print_jobs WHERE device_id = $1 AND idempotency_key = $2`,
        [deviceId, idemKey],
      );
      if (existing.rowCount > 0) {
        if (existing.rows[0].lines !== linesJson) {
          throw conflict('idempotency key already used with different print lines');
        }
        return { job_id: existing.rows[0].id, replayed: true };
      }
    }
    // v0.8.14 (F11-3): the queue is capped per device — an authorized
    // caller must not be able to bury a unit under unbounded jobs.
    if ((await countActivePrintJobs(deviceId)) >= MAX_ACTIVE_PRINT_JOBS) {
      throw badRequest('print queue is full for this device');
    }
    const jobId = randomUUID();
    try {
      await query(
        `INSERT INTO print_jobs(id, device_id, location_id, table_id, lines, idempotency_key) VALUES ($1,$2,$3,$4,$5,$6)`,
        // v0.8.14 (F11-3): lines are printed by ESC/POS hardware — strip
        // control characters before they can become printer commands.
        [jobId, deviceId, t.rows[0].location_id, tableId, linesJson, idemKey],
      );
    } catch (e) {
      // Lost a race against the same idempotency key: replay the winner —
      // with the same content check as the pre-insert lookup (L-6).
      if (idemKey && isUniqueViolation(e)) {
        const existing = await query<{ id: string; lines: string }>(
          `SELECT id, lines FROM print_jobs WHERE device_id = $1 AND idempotency_key = $2`,
          [deviceId, idemKey],
        );
        if (existing.rowCount > 0) {
          if (existing.rows[0].lines !== linesJson) {
            throw conflict('idempotency key already used with different print lines');
          }
          return { job_id: existing.rows[0].id, replayed: true };
        }
      }
      throw e;
    }
    return { job_id: jobId };
  });
}
