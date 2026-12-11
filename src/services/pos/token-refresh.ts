// D-7: POS OAuth token refresh (v0.6.7).
//
// Before this module, NOTHING refreshed OAuth tokens: token_expires_at was
// stored at connect time and never read. Square access tokens expire ~30
// days after issue, so every connected Square restaurant would have
// started failing payments on a schedule.
//
// Two layers:
//  - On-demand: getLocationPos calls ensureFreshPosToken() when the
//    stored token is expired or within 24h of expiry — the request
//    that needs the token refreshes it first (per-merchant mutex, so a
//    burst of concurrent requests refreshes once).
//  - Backstop: refreshExpiringTokens() (wired into the server's periodic
//    jobs) refreshes everything expiring within 48h and loudly logs
//    credentials that cannot be refreshed (no refresh token stored) so
//    they surface before payments start failing.
//
// FPA-13 M1: refresh is dispatched by pos_type, not hard-wired to Square.
// Clover stores an expiry + refresh token at OAuth connect time
// (clover.ts handleOAuthCallback) but previously had NO renewal path —
// only Square tokens were ever refreshed, on-demand and in the sweep.
// FB2-C M2: the Clover refresh does NOT mirror the callback's code
// exchange — Clover's documented refresh call is a different endpoint:
// POST {tokenHost}/oauth/v2/refresh carrying only client_id +
// refresh_token (no client_secret, no grant_type). The original code
// posted a refresh_token grant to /oauth/v2/token (the code-exchange
// endpoint), which Clover rejects — every Clover refresh would have
// failed once the POS is enabled.
//
// FPA-13 M2: a FAILED refresh records a per-merchant backoff. Previously
// the per-merchant lock was deleted on settle and failure returned null,
// so EVERY getLocationPos call re-attempted a blocking refresh against
// a dead credential. Now failures back off exponentially (5 min, doubling,
// capped at 1h) and callers fall back to the existing (stale) token
// while in backoff; a success clears the backoff.
import { query } from '../../db.js';
import { config } from '../../config.js';
import { decryptSecret, encryptSecret } from '../../crypto.js';
import { refreshSquareAccessToken } from '../../square.js';

const locks = new Map<string, Promise<string | null>>();

/** Pos types whose OAuth flow issues a refreshable token (FPA-13 M1). */
export const POS_REFRESHABLE_TYPES: ReadonlySet<string> = new Set(['square', 'clover']);

export function posSupportsRefresh(posType: string): boolean {
  return POS_REFRESHABLE_TYPES.has(posType);
}

// ---- FPA-13 M2: refresh-failure backoff -----------------------------------

export const REFRESH_BACKOFF_BASE_MS = 5 * 60_000;
export const REFRESH_BACKOFF_MAX_MS = 60 * 60_000;

export interface RefreshBackoffEntry {
  failures: number;
  lastFailureAt: number;
  nextAttemptAt: number;
}

const backoffKey = (merchantId: string, posType: string) => `${posType}:${merchantId}`;

/** In-memory failed-refresh state, keyed by `${posType}:${merchantId}`. */
export const refreshBackoffState = new Map<string, RefreshBackoffEntry>();

export function getRefreshBackoff(merchantId: string, posType = 'square'): RefreshBackoffEntry | undefined {
  return refreshBackoffState.get(backoffKey(merchantId, posType));
}

/** True while a merchant's refresh is backed off (FPA-13 M2). */
export function isInRefreshBackoff(merchantId: string, posType = 'square', now = Date.now()): boolean {
  const entry = refreshBackoffState.get(backoffKey(merchantId, posType));
  return !!entry && entry.nextAttemptAt > now;
}

/** Test hook: clear one merchant's backoff, or all of it (FPA-13 M2). */
export function resetRefreshBackoff(merchantId?: string, posType = 'square'): void {
  if (merchantId === undefined) refreshBackoffState.clear();
  else refreshBackoffState.delete(backoffKey(merchantId, posType));
}

function recordRefreshFailure(merchantId: string, posType: string): RefreshBackoffEntry {
  const key = backoffKey(merchantId, posType);
  const prev = refreshBackoffState.get(key);
  const failures = (prev?.failures ?? 0) + 1;
  const delay = Math.min(REFRESH_BACKOFF_BASE_MS * 2 ** (failures - 1), REFRESH_BACKOFF_MAX_MS);
  const now = Date.now();
  const entry: RefreshBackoffEntry = { failures, lastFailureAt: now, nextAttemptAt: now + delay };
  refreshBackoffState.set(key, entry);
  return entry;
}

// ---- Provider refresh calls -------------------------------------------------

export interface RefreshedTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: string | null;
}

/**
 * FPA-13 M1 / FB2-C M2: exchange a Clover OAuth refresh token for a
 * fresh access token via Clover's documented refresh endpoint:
 * POST {tokenHost}/oauth/v2/refresh with ONLY client_id + refresh_token
 * (the /oauth/v2/token endpoint is for the authorization-code exchange
 * and rejects this grant). tokenHost follows the callback:
 * api.clover.com in production, apisandbox.dev.clover.com otherwise.
 * Clover refresh tokens are SINGLE-USE: the presented token dies the
 * moment a new pair is issued, which is why refreshPosMerchant persists
 * the new pair (with retries) before it reports success.
 */
export async function refreshCloverAccessToken(refreshToken: string): Promise<RefreshedTokens> {
  if (!config.cloverAppId) throw new Error('CLOVER_APP_ID not set');
  const tokenHost =
    config.cloverEnv === 'production' ? 'https://api.clover.com' : 'https://apisandbox.dev.clover.com';
  const res = await fetch(`${tokenHost}/oauth/v2/refresh`, {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: config.cloverAppId,
      refresh_token: refreshToken,
    }),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    throw new Error(`Clover token refresh failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
  }
  return {
    accessToken: String(data.access_token),
    refreshToken: String(data.refresh_token ?? refreshToken),
    expiresAt: data.access_token_expiration
      ? new Date(Number(data.access_token_expiration) * 1000).toISOString()
      : data.expires_at
        ? String(data.expires_at)
        : null,
  };
}

// ---- FB2-C round 3 (C-R2 M1): the persist gate -----------------------------
// Round 2 made the pos_credentials write the success gate, but the gate
// leaked three ways: (1) `persisted` was set whenever the UPDATE did not
// THROW — a zero-row update (credential row deleted or replaced
// mid-refresh, disconnect/reconnect race) counted as persisted while the
// single-use pair landed nowhere; (2) the retry window was 50/100 ms
// (~150 ms total), far shorter than a Neon compute wake or a connection
// blip, so a transient fault still burned the pair; (3) on total failure
// the fresh pair was DISCARDED and the merchant stayed pinned to the
// dead refresh token even though a valid pair was in hand. Now:
//  - the write counts as persisted ONLY when it reports rowCount === 1;
//    a zero-row update is a credential loss, exactly like a thrown error;
//  - the WRITE (never the provider refresh) is retried on a
//    250 ms / 1 s / 3 s schedule (4 attempts, ~4.25 s of cover);
//  - if every attempt fails, the pair is STASHED in memory and the next
//    call for the merchant retries the WRITE from the stash — the
//    provider is NOT called again. The stash is keyed by merchant +
//    pos_type and records which presented refresh token minted it: a
//    later call presenting a DIFFERENT token (a reconnect wrote a fresh
//    pair in the meantime) supersedes and drops the stash. The stash
//    dies with the process — that is the one case where the CRITICAL
//    log's "merchant must reconnect" becomes literally true, and the
//    log says so.
// The gate is provider-agnostic: it protects whichever pair the
// provider returned, for any pos_type (see the Square note in
// refreshPosMerchant).
export const PERSIST_RETRY_DELAYS_MS: readonly number[] = [250, 1_000, 3_000];

export interface PendingPersistEntry {
  fresh: RefreshedTokens;
  /** The refresh token whose exchange minted `fresh`. */
  mintedFromRefreshToken: string;
  stashedAt: number;
}

/** In-memory unpersisted pairs, keyed by `${posType}:${merchantId}`. */
export const pendingPersistState = new Map<string, PendingPersistEntry>();

export function getPendingPersist(merchantId: string, posType = 'square'): PendingPersistEntry | undefined {
  return pendingPersistState.get(backoffKey(merchantId, posType));
}

/** Test hook: clear one merchant's pending-persist stash, or all of it. */
export function resetPendingPersist(merchantId?: string, posType = 'square'): void {
  if (merchantId === undefined) pendingPersistState.clear();
  else pendingPersistState.delete(backoffKey(merchantId, posType));
}

// Test seam (mirrors payments.ts's __setDurablePoolForTests): swaps the
// executor for the pos_credentials persist write so tests can
// fault-inject transient write failures against the real (pg-mem) DB.
type PersistExecutor = (sql: string, params: unknown[]) => Promise<{ rowCount: number }>;
let persistExecutorOverride: PersistExecutor | null = null;
export function __setPersistExecutorForTests(exec: PersistExecutor | null): void {
  persistExecutorOverride = exec;
}

/**
 * Write the fresh pair to pos_credentials — the refresh success gate.
 * Retries the WRITE on PERSIST_RETRY_DELAYS_MS; succeeds only on a
 * one-row update. Returns the last failure for the caller's CRITICAL
 * log when every attempt fails.
 */
async function persistFreshPair(
  posType: string,
  merchantId: string,
  fresh: RefreshedTokens,
): Promise<{ ok: true } | { ok: false; error: unknown }> {
  let lastError: unknown;
  const attempts = PERSIST_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const exec: PersistExecutor =
        persistExecutorOverride ?? ((sql, params) => query(sql, params as unknown[]));
      const res = await exec(
        `UPDATE pos_credentials SET access_token_enc = $3, refresh_token_enc = $4, token_expires_at = $5
         WHERE merchant_id = $1 AND pos_type = $2`,
        [merchantId, posType, encryptSecret(fresh.accessToken), encryptSecret(fresh.refreshToken), fresh.expiresAt],
      );
      if (res.rowCount === 1) return { ok: true };
      // C-R2 M1: a zero-row UPDATE persisted NOTHING — the credential
      // row is gone (deleted/replaced mid-refresh). That is a loss,
      // not a success: fall through to the retry schedule and, if it
      // never lands, to the CRITICAL path.
      lastError = new Error(
        `pos_credentials persist for merchant ${merchantId} (${posType}) matched ${res.rowCount} rows`,
      );
    } catch (e) {
      lastError = e;
    }
    if (attempt <= PERSIST_RETRY_DELAYS_MS.length) {
      await new Promise((r) => setTimeout(r, PERSIST_RETRY_DELAYS_MS[attempt - 1]));
    }
  }
  return { ok: false, error: lastError };
}

function refreshTokensFor(posType: string, refreshToken: string): Promise<RefreshedTokens> {
  if (posType === 'square') return refreshSquareAccessToken(refreshToken);
  if (posType === 'clover') return refreshCloverAccessToken(refreshToken);
  return Promise.reject(new Error(`token refresh is not supported for ${posType}`));
}

/**
 * Refresh one merchant's credential for the given pos_type and persist
 * the new tokens to BOTH stores (pos_credentials is the read path;
 * merchants mirrors it from the OAuth callback). Returns the fresh
 * access token, or null on failure / while in FPA-13 M2 backoff
 * (logged — the caller falls back to the stored token).
 */
export function refreshPosMerchant(posType: string, merchantId: string, refreshToken: string): Promise<string | null> {
  const lockKey = backoffKey(merchantId, posType);
  const existing = locks.get(lockKey);
  if (existing) return existing;
  // FB2-C round 3 (C-R2 M1): a stashed pair skips the FPA-13 M2 backoff
  // gate — retrying it is a bounded DB write, never a provider call,
  // and waiting out the backoff only risks losing the pair to a
  // process restart.
  const stash = pendingPersistState.get(lockKey);
  // FPA-13 M2: don't re-attempt a blocking refresh while backed off.
  if (!stash && isInRefreshBackoff(merchantId, posType)) return Promise.resolve(null);
  const run = (async (): Promise<string | null> => {
    try {
      // FB2-C M2: persist BEFORE reporting success — and retry the
      // persist, not the refresh. Clover refresh tokens are explicitly
      // single-use: once the provider answers, the OLD refresh token
      // is dead, so a failed write here loses the credential entirely
      // if we simply back off and retry the refresh later. (Square:
      // refreshSquareAccessToken persists whatever refresh token the
      // response carries — data.refresh_token ?? the presented one —
      // so IF Square rotates, the rotated token is exactly as exposed;
      // the gate below is provider-agnostic and protects either way.
      // The code alone does not prove Square rotates today.)
      // FB2-C round 3 (C-R2 M1): the pos_credentials write is the
      // success gate with teeth — rowCount === 1 required, a
      // 250 ms / 1 s / 3 s retry schedule on the WRITE, and on total
      // failure the pair is stashed so the NEXT call retries the
      // write instead of re-calling the provider.
      let fresh: RefreshedTokens;
      if (stash && stash.mintedFromRefreshToken === refreshToken) {
        // Write-retry from the stash: the provider is NOT called again.
        fresh = stash.fresh;
      } else {
        if (stash) {
          // A different token presented than the one that minted the
          // stash (e.g. the merchant reconnected and a fresh pair was
          // written by the OAuth callback): the stash is superseded.
          pendingPersistState.delete(lockKey);
        }
        fresh = await refreshTokensFor(posType, refreshToken);
      }
      const persisted = await persistFreshPair(posType, merchantId, fresh);
      if (!persisted.ok) {
        pendingPersistState.set(lockKey, {
          fresh,
          mintedFromRefreshToken: refreshToken,
          stashedAt: Date.now(),
        });
        console.error(
          `[token-refresh] CRITICAL: ${posType} refresh for merchant ${merchantId} SUCCEEDED at the provider but the new token pair could not be persisted after ${PERSIST_RETRY_DELAYS_MS.length + 1} attempts — the presented refresh token is single-use and now dead. The fresh pair is stashed in memory and the next call retries the WRITE (no new provider refresh); if the process restarts first, the merchant must reconnect:`,
          persisted.error,
        );
        recordRefreshFailure(merchantId, posType);
        return null;
      }
      pendingPersistState.delete(lockKey);
      // merchants is a legacy mirror of pos_credentials (the read path).
      // FB2-C L7: the mirror predicate is sound (merchants.pos_type is
      // NOT NULL DEFAULT 'square' since migration 005, and a merchant's
      // row carries the pos_type being refreshed) — but a mirror failure
      // must never be swallowed silently again: log it.
      await query(
        `UPDATE merchants SET access_token_enc = $2, refresh_token_enc = $3, token_expires_at = $4
         WHERE id = $1 AND pos_type = $5`,
        [merchantId, encryptSecret(fresh.accessToken), encryptSecret(fresh.refreshToken), fresh.expiresAt, posType],
      ).catch((e) => {
        console.error(`[token-refresh] merchants mirror update failed for merchant ${merchantId} (${posType}); pos_credentials holds the fresh pair:`, e);
      });
      // FPA-13 M2: a success clears any recorded backoff.
      resetRefreshBackoff(merchantId, posType);
      console.log(`[token-refresh] ${posType} token refreshed for merchant ${merchantId} (expires ${fresh.expiresAt ?? 'unknown'})`);
      return fresh.accessToken;
    } catch (e) {
      const entry = recordRefreshFailure(merchantId, posType);
      console.error(
        `[token-refresh] ${posType} token refresh FAILED for merchant ${merchantId} (failure #${entry.failures}, backing off until ${new Date(entry.nextAttemptAt).toISOString()}):`,
        e,
      );
      return null;
    }
  })();
  locks.set(lockKey, run);
  run.then(() => locks.delete(lockKey), () => locks.delete(lockKey));
  return run;
}

/** Square-named wrapper kept for existing callers/tests (D-7). */
export function refreshSquareMerchant(merchantId: string, refreshToken: string): Promise<string | null> {
  return refreshPosMerchant('square', merchantId, refreshToken);
}

/**
 * On-demand check used by getLocationPos: given the stored credential's
 * expiry and (encrypted) refresh token, refresh when expired or within
 * 24h of expiry, for any pos_type whose adapter supports refresh
 * (FPA-13 M1: square + clover). Returns the token to use (fresh on
 * success, the current one otherwise — including while in FPA-13 M2
 * backoff) — never throws.
 */
export async function ensureFreshPosToken(args: {
  posType: string;
  merchantId: string;
  currentToken: string;
  refreshTokenEnc: string | null;
  expiresAt: string | null;
}): Promise<string> {
  if (!posSupportsRefresh(args.posType)) return args.currentToken;
  if (!args.expiresAt || !args.refreshTokenEnc) return args.currentToken;
  const expMs = new Date(args.expiresAt).getTime();
  if (!Number.isFinite(expMs) || expMs - Date.now() > 24 * 3600_000) return args.currentToken;
  let refreshToken = '';
  try {
    refreshToken = decryptSecret(args.refreshTokenEnc);
  } catch {
    return args.currentToken;
  }
  if (!refreshToken) return args.currentToken;
  const fresh = await refreshPosMerchant(args.posType, args.merchantId, refreshToken);
  return fresh ?? args.currentToken;
}

/** Square-named wrapper kept for existing callers/tests (D-7). */
export async function ensureFreshSquareToken(args: {
  merchantId: string;
  currentToken: string;
  refreshTokenEnc: string | null;
  expiresAt: string | null;
}): Promise<string> {
  return ensureFreshPosToken({ posType: 'square', ...args });
}

/**
 * Backstop sweep: refresh every credential expiring within 48h (or
 * already expired). FPA-13 M1: no longer Square-only — any pos_type
 * whose credential HAS a refresh token stored is dispatched through
 * its own provider refresh. Credentials expiring within 7 days WITHOUT
 * a usable refresh token (or for a pos_type with no refresh path) are
 * counted and logged as alerts — those restaurants must reconnect
 * before their tokens die.
 */
export async function refreshExpiringTokens(): Promise<{ refreshed: number; failed: number; unrefreshable: number }> {
  const rows = await query<{ merchant_id: string; pos_type: string; refresh_token_enc: string | null; token_expires_at: string }>(
    `SELECT merchant_id, pos_type, refresh_token_enc, token_expires_at FROM pos_credentials
     WHERE token_expires_at IS NOT NULL
       AND token_expires_at < now() + interval '7 days'`,
  );
  let refreshed = 0;
  let failed = 0;
  let unrefreshable = 0;
  for (const row of rows.rows) {
    const expMs = new Date(row.token_expires_at).getTime();
    let refreshToken = '';
    try {
      refreshToken = row.refresh_token_enc ? decryptSecret(row.refresh_token_enc) : '';
    } catch {
      refreshToken = '';
    }
    if (!refreshToken || !posSupportsRefresh(row.pos_type)) {
      unrefreshable += 1;
      console.error(
        `[token-refresh] ALERT: ${row.pos_type} credential for merchant ${row.merchant_id} expires ${row.token_expires_at} and has NO usable refresh token — the restaurant must reconnect`,
      );
      continue;
    }
    if (expMs - Date.now() > 48 * 3600_000) continue; // inside 7d alert window but not yet in the 48h refresh window
    const fresh = await refreshPosMerchant(row.pos_type, row.merchant_id, refreshToken);
    if (fresh) refreshed += 1;
    else failed += 1;
  }
  return { refreshed, failed, unrefreshable };
}
