// Restaurant portal authentication: email+password login issuing per-user
// bearer tokens (7-day expiry). Tokens are 256-bit random values; only
// their SHA-256 hex digest is stored in portal_tokens.
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { query } from '../db.js';
import { hashPassword, verifyPasswordForm } from '../crypto.js';
import { normalizeIp } from '../rate-limit.js';
import { badRequest, httpError, unauthorized } from '../http.js';
import { assertNotDemoLocation } from '../services/demo-guard.js';

const TOKEN_TTL_DAYS = 7;

// In-memory login rate limiter: 10 FAILED attempts per 5 minutes, tracked
// per IP AND per email (v0.6.4: the per-IP counter alone let an attacker
// rotate IPs against one account; the per-email counter closes that).
// v0.10.5 (C3-6-3): the counters used to increment on EVERY attempt,
// successes included, before the password was even checked — so an
// attacker could lock a restaurant out of its own account with 10 bad
// tries, and a busy shared owner login could lock itself out with 11
// good ones. Now: limits are PEEKED without incrementing, only failures
// bump them, a success clears the per-email counter, and the per-IP key
// goes through the shared normalizeIp (/64 grouping, F5-5) so IPv6
// rotation no longer hands out a fresh bucket per address.
// FPA-02 H1: the peek is backed by an in-flight reservation (see
// loginInFlight below) — without it, a parallel burst all passed the
// peek during the awaited scrypt and the limit never engaged.
// (Single-process; a distributed limiter comes with production hardening.)
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const loginAttemptsByEmail = new Map<string, { count: number; resetAt: number }>();
const LOGIN_LIMIT = 10;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;

// Prune expired entries so the maps can't grow without bound (v0.6.4).
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of loginAttempts) if (now >= v.resetAt) loginAttempts.delete(k);
  for (const [k, v] of loginAttemptsByEmail) if (now >= v.resetAt) loginAttemptsByEmail.delete(k);
}, 60 * 1000).unref();

function failureCount(map: Map<string, { count: number; resetAt: number }>, key: string): number {
  const e = map.get(key);
  if (!e || Date.now() >= e.resetAt) return 0;
  return e.count;
}

// FPA-02 H1: peek-then-bump-after-scrypt was racy — a parallel burst all
// passed the peek before the first failure landed, collapsing the
// per-email limit to the global per-IP limiter. Attempts now RESERVE a
// slot in both buckets before the first await: in-flight attempts count
// toward the limit while they run, the reservation is released when the
// attempt settles, and only a real failure converts into a counted bump
// (bumpFailure below, unchanged). Successes still never count (C3-6-3).
const loginInFlight = new Map<string, number>();

function inFlight(bucket: string, key: string): number {
  return loginInFlight.get(`${bucket}:${key}`) ?? 0;
}

function loginAllowed(ipKey: string, emailKey: string): boolean {
  return (
    failureCount(loginAttempts, ipKey) + inFlight('ip', ipKey) < LOGIN_LIMIT &&
    failureCount(loginAttemptsByEmail, emailKey) + inFlight('email', emailKey) < LOGIN_LIMIT
  );
}

function reserveLogin(ipKey: string, emailKey: string): void {
  loginInFlight.set(`ip:${ipKey}`, inFlight('ip', ipKey) + 1);
  loginInFlight.set(`email:${emailKey}`, inFlight('email', emailKey) + 1);
}

function releaseLogin(ipKey: string, emailKey: string): void {
  for (const k of [`ip:${ipKey}`, `email:${emailKey}`]) {
    const n = (loginInFlight.get(k) ?? 0) - 1;
    if (n <= 0) loginInFlight.delete(k);
    else loginInFlight.set(k, n);
  }
}

function bumpFailure(map: Map<string, { count: number; resetAt: number }>, key: string): void {
  const now = Date.now();
  const e = map.get(key);
  if (!e || now >= e.resetAt) {
    map.set(key, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
    return;
  }
  e.count += 1;
}

// Precomputed scrypt hash of a throwaway password. Unknown-email logins verify
// against this so they pay the same scrypt cost as real ones — otherwise the
// response time reveals which emails have accounts (v0.6.4, mirrors admin.ts).
const DUMMY_PASSWORD_HASH =
  'scrypt$82718a0d4fc3d71d0bbd1a295ad48a7d$56c2749fc37bb2420f83ee4258029092ce9140412cb272d321549da40950d310a6faa951282f5e66c20d8be96ffd98fbaa2dc9d48adc19345dcd8534c1cc53e1';

export interface PortalIdentity {
  id: string;
  email: string;
  role: string;
  location_id: string;
  // FPA-02 M1: the identity carries the temp-password state so callers can
  // enforce it server-side (previously getPortalUser never selected
  // must_change_password and the flag was UI decoration only).
  // temp_password_expires_at is an ISO string, or null when no temporary
  // password is outstanding (migration 039).
  must_change_password: boolean;
  temp_password_expires_at: string | null;
}

interface PortalUser extends PortalIdentity {
  password_hash: string;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export async function portalRoutes(app: FastifyInstance): Promise<void> {
  // FPA-02 M1: must_change_password is enforced SERVER-SIDE, not just by
  // the portal UI. A user still on a temporary password may reach ONLY
  // the change-password, logout and current-user (/me) endpoints of this
  // module; any other route registered here answers
  // 403 { error: 'password_change_required' }. (Other modules read the
  // flag off the PortalIdentity getPortalUser returns — e.g. the portal
  // check-detail path in routes/customer.ts enforces the same 403.)
  const MUST_CHANGE_ALLOWED = new Set([
    '/api/portal/change-password',
    '/api/portal/logout',
    '/api/portal/me',
  ]);
  app.addHook('preHandler', async (req: FastifyRequest) => {
    const path = req.url.split('?')[0];
    if (path === '/api/portal/login' || MUST_CHANGE_ALLOWED.has(path)) return;
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.authorization ?? '');
    if (!m) return; // no token: the route's own auth check answers 401
    const me = await getPortalUser(m[1]);
    if (me?.must_change_password) {
      throw httpError(403, 'password_change_required', 'password_change_required');
    }
  });

  // Public: exchange email+password for a bearer token.
  // Generic error on failure (no user enumeration). Rate-limited per IP.
  app.post('/api/portal/login', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const ipKey = normalizeIp(req.ip);
    const emailKey = email || '-';
    // v0.10.5 (C3-6-3): peek first — a blocked caller is refused WITHOUT
    // extending either counter, and only real failures bump them below.
    // FPA-02 H1: the peek also counts in-flight reservations (see
    // reserveLogin) so a parallel burst can't all slip past it.
    if (!loginAllowed(ipKey, emailKey)) {
      return reply.code(429).send({ error: 'too many failed login attempts, try again in a few minutes' });
    }
    if (!email || !password || email.length > 320 || password.length > 200) {
      throw badRequest('email and password are required');
    }

    // Reserve BEFORE the first await (the user lookup + scrypt below):
    // from here until the finally, this attempt occupies a slot in both
    // buckets, so concurrent attempts see the limit as already spent.
    reserveLogin(ipKey, emailKey);
    try {
      const u = await query<PortalUser>(
        `SELECT id, email, password_hash, role, location_id, must_change_password, temp_password_expires_at FROM portal_users WHERE email = $1`,
        [email],
      );
      const user = u.rows[0];
      // Always run scrypt — against the dummy hash when the email is unknown —
      // so timing does not reveal which emails exist (v0.6.4).
      const form = await verifyPasswordForm(password, user ? user.password_hash : DUMMY_PASSWORD_HASH);
      if (form === null || !user) {
        bumpFailure(loginAttempts, ipKey);
        bumpFailure(loginAttemptsByEmail, emailKey);
        throw unauthorized('invalid email or password');
      }
      // FPA-02 M1: an EXPIRED temporary password (migration 039) no longer
      // logs in at all — the owner must be re-provisioned / reset by the
      // admin. NULL expiry = no temp password outstanding (or legacy row).
      if (user.must_change_password === true && user.temp_password_expires_at) {
        const expiresAt = new Date(user.temp_password_expires_at).getTime();
        if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
          throw httpError(401, 'temp_password_expired', 'temp_password_expired');
        }
      }
      // Success: past failures against this email stop counting (the owner
      // typo'd a few times, then got in — no lingering lockout debt).
      loginAttemptsByEmail.delete(emailKey);
      // v0.10.4 (C3-5-5b): a 'raw' match means the stored hash predates the
      // F5-21 NFC normalization — upgrade it in place so this account verifies
      // through the fast NFC path from now on. Best-effort: a failed rehash
      // must never fail a valid login (the raw fallback will match again).
      if (form === 'raw') {
        await query(`UPDATE portal_users SET password_hash = $1 WHERE id = $2`, [
          await hashPassword(password),
          user.id,
        ]).catch((e) => req.log.warn({ err: e }, 'password rehash on login failed'));
      }

      const token = randomBytes(32).toString('hex');
      await query(
        `INSERT INTO portal_tokens(token_hash, user_id, expires_at)
         VALUES ($1, $2, now() + ($3 || ' days')::interval)`,
        [hashToken(token), user.id, String(TOKEN_TTL_DAYS)],
      );
      // Opportunistic cleanup of expired tokens.
      await query(`DELETE FROM portal_tokens WHERE expires_at <= now()`);

      return {
        token,
        user: {
          email: user.email,
          role: user.role,
          location_id: user.location_id,
          // v0.10.5 (C3-6-5): a provisioned owner still runs on the one-time
          // temporary password until they change it — the portal UI forces
          // the change screen on this flag.
          must_change_password: user.must_change_password === true,
        },
      };
    } finally {
      releaseLogin(ipKey, emailKey);
    }
  });

  // Authenticated: change the caller's password (v0.10.5, C3-6-5). The
  // provisioned temp password must not become the permanent credential:
  // this route verifies the current password, stores the new hash, clears
  // must_change_password, and revokes the user's OTHER tokens (the calling
  // token stays valid so the owner isn't logged out mid-flow).
  app.post('/api/portal/change-password', async (req: FastifyRequest) => {
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.authorization ?? '');
    const me = m ? await getPortalUser(m[1]) : null;
    if (!me) throw unauthorized('invalid or expired session');
    // FPA-04 M2 (portal leg): the shared demo location's owner credential
    // is published with the demo — changing it would lock every prospect
    // (and the founder) out of the demo, so the demo guard refuses it.
    await assertNotDemoLocation(me.location_id, 'password change');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const current = typeof body.current_password === 'string' ? body.current_password : '';
    const next = typeof body.new_password === 'string' ? body.new_password : '';
    if (!current || current.length > 200) throw badRequest('current_password is required');
    if (!next || next.length < 10 || next.length > 200) {
      throw badRequest('new_password must be 10-200 characters');
    }
    if (next === current) throw badRequest('new_password must differ from the current password');
    const u = await query<PortalUser>(
      `SELECT id, email, password_hash, role, location_id FROM portal_users WHERE id = $1`,
      [me.id],
    );
    const user = u.rows[0];
    if (!user) throw unauthorized('invalid or expired session');
    const form = await verifyPasswordForm(current, user.password_hash);
    if (form === null) throw unauthorized('current password is incorrect');
    // FPA-02 M1: a successful change clears the temp-password expiry too —
    // no temporary password is outstanding once the owner sets their own.
    await query(
      `UPDATE portal_users SET password_hash = $1, must_change_password = false, temp_password_expires_at = NULL WHERE id = $2`,
      [await hashPassword(next), user.id],
    );
    await query(`DELETE FROM portal_tokens WHERE user_id = $1 AND token_hash <> $2`, [
      user.id,
      hashToken(m![1]),
    ]);
    return { ok: true };
  });

  // Authenticated: the current user (FPA-02 M1: one of the three endpoints
  // a must-change-password user may still reach — the portal UI reads the
  // flag from here to drive the forced change screen).
  app.get('/api/portal/me', async (req: FastifyRequest) => {
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.authorization ?? '');
    const me = m ? await getPortalUser(m[1]) : null;
    if (!me) throw unauthorized('invalid or expired session');
    return {
      user: {
        id: me.id,
        email: me.email,
        role: me.role,
        location_id: me.location_id,
        must_change_password: me.must_change_password,
      },
    };
  });

  // Authenticated: invalidate the calling token (logout).
  app.post('/api/portal/logout', async (req) => {
    const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(req.headers.authorization ?? '');
    if (m) await query(`DELETE FROM portal_tokens WHERE token_hash = $1`, [hashToken(m[1])]);
    return { ok: true };
  });
}

/** Validate a portal bearer token against portal_tokens (unexpired). Fail-closed. */
export async function isValidPortalToken(presented: string): Promise<boolean> {
  return (await getPortalUser(presented)) !== null;
}

/** Resolve a portal bearer token to the user's identity (null when invalid/expired). */
export async function getPortalUser(presented: string): Promise<PortalIdentity | null> {
  if (!presented) return null;
  let row: PortalIdentity | undefined;
  try {
    const r = await query<PortalIdentity>(
      `SELECT u.id, u.email, u.role, u.location_id, u.must_change_password, u.temp_password_expires_at
       FROM portal_tokens t JOIN portal_users u ON u.id = t.user_id
       WHERE t.token_hash = $1 AND t.expires_at > now()`,
      [hashToken(presented)],
    );
    row = r.rows[0];
  } catch (e) {
    // FPA-02 M2: a DB error is NOT an invalid token. The old catch returned
    // null for ANY failure, callers answered 401, and the portal dropped
    // the session token on every transient DB blip. A genuine no-row
    // result still returns null (→ 401); a lookup FAILURE surfaces as a
    // retryable 503 so the client keeps its token and retries.
    console.error('[portal] getPortalUser lookup failed:', e);
    throw httpError(503, 'portal authentication is temporarily unavailable — please retry', 'portal_auth_unavailable');
  }
  if (!row) return null;
  // FPA-02 M1: normalize the temp-password fields (pg returns TIMESTAMPTZ
  // as a Date, pg-mem as a string) for the identity's consumers.
  const rawExpiry: unknown = row.temp_password_expires_at;
  return {
    ...row,
    must_change_password: row.must_change_password === true,
    temp_password_expires_at:
      rawExpiry instanceof Date ? rawExpiry.toISOString() : typeof rawExpiry === 'string' ? rawExpiry : null,
  };
}
