// Fix Batch 2 (FPA-17 M1 = FPA-04 M4): the admin provisioning trap.
// POST /api/admin/locations used to lose the one-time temp password
// forever when the create response was lost after the server committed:
// a retry hit 409 owner_email_in_use and no reset route existed.
//
// Proves:
//  (a) same Idempotency-Key retry -> 200 alreadyExisted, SAME location,
//      NO second location, NO new temp password issued.
//  (b) different key (and no key) with an already-used owner email ->
//      still 409 owner_email_in_use.
//  (c) provisioning stamps temp_password_expires_at ~72h out.
//  (d) POST /api/admin/locations/:id/reset-owner-password requires
//      founder auth (401 without).
//  (e) reset issues a working new temp password: login with it succeeds,
//      must_change_password is set, expiry is ~72h out, and the OLD
//      password no longer works.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-admin.test.ts
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { scryptSync, randomBytes } from 'node:crypto';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = ['test', 'token'].join('-');
process.env.SQUARE_APP_ID = process.env.SQUARE_APP_ID || 'sq0idp-test-app';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);
const ADMIN_PASSWORD = ['founder', 'pass', 'fb2'].join('-');
const salt = randomBytes(16);
process.env.ADMIN_USERNAME = 'founder';
process.env.ADMIN_PASSWORD_HASH = `scrypt$${salt.toString('hex')}$${scryptSync(ADMIN_PASSWORD, salt, 64).toString('hex')}`;

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { buildApp } = await import('../src/index.js');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let app: any;
let adminToken = '';
let locationId = '';
let firstTempPassword = '';

async function adminLogin() {
  const res = await app.inject({
    method: 'POST', url: '/api/admin/login',
    payload: { username: 'founder', password: ADMIN_PASSWORD },
  });
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.payload).token as string;
}

async function createRestaurant(payload: Record<string, unknown>, key?: string) {
  return app.inject({
    method: 'POST', url: '/api/admin/locations',
    headers: {
      authorization: `Bearer ${adminToken}`,
      ...(key ? { 'idempotency-key': key } : {}),
    },
    payload,
  });
}

async function portalLogin(email: string, password: string) {
  return app.inject({ method: 'POST', url: '/api/portal/login', payload: { email, password } });
}

function hoursFromNow(iso: string): number {
  return (new Date(iso).getTime() - Date.now()) / 3_600_000;
}

before(async () => {
  await migrate();
  app = await buildApp();
  adminToken = await adminLogin();
});

describe('FB2 admin provisioning idempotency + reset (FPA-17 M1)', () => {
  it('(a)+(c) first create with a key provisions and stamps a ~72h temp-password expiry', async () => {
    const res = await createRestaurant(
      { name: 'Idempotent Bistro', owner_email: 'owner@idem.example', tier: 'base', plan: 'commission', table_count: 2 },
      'fb2-key-1',
    );
    assert.equal(res.statusCode, 200, res.payload);
    const body = JSON.parse(res.payload);
    assert.equal(body.alreadyExisted, false);
    assert.ok(body.location_id);
    assert.equal(typeof body.temp_password, 'string');
    locationId = body.location_id;
    firstTempPassword = body.temp_password;

    const owner = await query<any>(`SELECT * FROM portal_users WHERE email = 'owner@idem.example'`);
    assert.equal(owner.rows.length, 1);
    assert.equal(owner.rows[0].must_change_password, true);
    assert.ok(owner.rows[0].temp_password_expires_at, 'expiry is stamped at provisioning');
    const hrs = hoursFromNow(owner.rows[0].temp_password_expires_at);
    assert.ok(hrs > 71 && hrs < 73, `expiry ~72h out (got ${hrs.toFixed(2)}h)`);

    const keyRow = await query<any>(`SELECT * FROM provisioning_keys WHERE key = 'fb2-key-1'`);
    assert.equal(keyRow.rows.length, 1);
    assert.equal(keyRow.rows[0].location_id, locationId);
  });

  it('(a) same-key retry returns the existing location — no 409, no second location, no new password', async () => {
    const before = await query(`SELECT COUNT(*)::int AS n FROM locations`);
    const res = await createRestaurant(
      { name: 'Idempotent Bistro', owner_email: 'owner@idem.example', tier: 'base', plan: 'commission', table_count: 2 },
      'fb2-key-1',
    );
    assert.equal(res.statusCode, 200, res.payload);
    const body = JSON.parse(res.payload);
    assert.equal(body.alreadyExisted, true);
    assert.equal(body.location_id, locationId, 'resolves to the originally created location');
    assert.equal(body.owner_email, 'owner@idem.example');
    assert.equal(body.temp_password, undefined, 'a repeat NEVER issues a new password');
    const after = await query(`SELECT COUNT(*)::int AS n FROM locations`);
    assert.equal(after.rows[0].n, before.rows[0].n, 'no second location was created');
    const owners = await query(`SELECT id FROM portal_users WHERE email = 'owner@idem.example'`);
    assert.equal(owners.rows.length, 1, 'no second owner row');
    // The original temp password is untouched by the retry.
    const login = await portalLogin('owner@idem.example', firstTempPassword);
    assert.equal(login.statusCode, 200, login.payload);
  });

  it('(b) different key / no key with the same owner email still 409s owner_email_in_use', async () => {
    const diffKey = await createRestaurant(
      { name: 'Dupe Different Key', owner_email: 'owner@idem.example', tier: 'base', plan: 'commission' },
      'fb2-key-2',
    );
    assert.equal(diffKey.statusCode, 409, diffKey.payload);
    assert.equal(JSON.parse(diffKey.payload).code, 'owner_email_in_use');

    const noKey = await createRestaurant({
      name: 'Dupe No Key', owner_email: 'owner@idem.example', tier: 'base', plan: 'commission',
    });
    assert.equal(noKey.statusCode, 409, noKey.payload);
    assert.equal(JSON.parse(noKey.payload).code, 'owner_email_in_use');

    const ghost = await query(`SELECT id FROM locations WHERE name IN ('Dupe Different Key','Dupe No Key')`);
    assert.equal(ghost.rows.length, 0, 'nothing partial survives a 409');
  });

  it('(d) reset-owner-password requires founder auth', async () => {
    const noAuth = await app.inject({
      method: 'POST', url: `/api/admin/locations/${locationId}/reset-owner-password`, payload: {},
    });
    assert.equal(noAuth.statusCode, 401);
    const bogus = await app.inject({
      method: 'POST', url: `/api/admin/locations/${locationId}/reset-owner-password`,
      headers: { authorization: 'Bearer not-a-real-session' }, payload: {},
    });
    assert.equal(bogus.statusCode, 401);
    // Neither attempt changed the password.
    const login = await portalLogin('owner@idem.example', firstTempPassword);
    assert.equal(login.statusCode, 200, login.payload);
  });

  it('(e) reset issues a working new temp password; the old one dies', async () => {
    const res = await app.inject({
      method: 'POST', url: `/api/admin/locations/${locationId}/reset-owner-password`,
      headers: { authorization: `Bearer ${adminToken}` }, payload: {},
    });
    assert.equal(res.statusCode, 200, res.payload);
    const body = JSON.parse(res.payload);
    assert.equal(body.location_id, locationId);
    assert.equal(body.owner_email, 'owner@idem.example');
    assert.equal(typeof body.temp_password, 'string');
    assert.notEqual(body.temp_password, firstTempPassword);

    const owner = await query<any>(`SELECT * FROM portal_users WHERE email = 'owner@idem.example'`);
    assert.equal(owner.rows[0].must_change_password, true, 'owner must change the reset password');
    assert.ok(owner.rows[0].temp_password_expires_at, 'reset stamps an expiry');
    const hrs = hoursFromNow(owner.rows[0].temp_password_expires_at);
    assert.ok(hrs > 71 && hrs < 73, `reset expiry ~72h out (got ${hrs.toFixed(2)}h)`);

    const login = await portalLogin('owner@idem.example', body.temp_password);
    assert.equal(login.statusCode, 200, login.payload);
    assert.ok(JSON.parse(login.payload).token, 'new temp password logs the owner in');

    const oldLogin = await portalLogin('owner@idem.example', firstTempPassword);
    assert.equal(oldLogin.statusCode, 401, 'the OLD password no longer works');
  });

  it('(e2) reset on an unknown location 404s', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/admin/locations/00000000-0000-0000-0000-000000000000/reset-owner-password',
      headers: { authorization: `Bearer ${adminToken}` }, payload: {},
    });
    assert.equal(res.statusCode, 404, res.payload);
  });

  it('(f) B-M3: reset REVOKES the owner\u2019s live portal sessions', async () => {
    // The owner logs in with the current (reset-issued) password and
    // holds a live token.
    const owner = await query<any>(`SELECT id FROM portal_users WHERE email = 'owner@idem.example'`);
    const ownerId = owner.rows[0].id;
    const login = await portalLogin('owner@idem.example', JSON.parse((await app.inject({
      method: 'POST', url: `/api/admin/locations/${locationId}/reset-owner-password`,
      headers: { authorization: `Bearer ${adminToken}` }, payload: {},
    })).payload).temp_password);
    assert.equal(login.statusCode, 200, login.payload);
    const liveToken = JSON.parse(login.payload).token as string;
    const meBefore = await app.inject({
      method: 'GET', url: '/api/portal/me', headers: { authorization: `Bearer ${liveToken}` },
    });
    assert.equal(meBefore.statusCode, 200, 'the session is live before the reset');

    // A second reset must kill that session, not just the password.
    const res = await app.inject({
      method: 'POST', url: `/api/admin/locations/${locationId}/reset-owner-password`,
      headers: { authorization: `Bearer ${adminToken}` }, payload: {},
    });
    assert.equal(res.statusCode, 200, res.payload);
    const tokens = await query(`SELECT token_hash FROM portal_tokens WHERE user_id = $1`, [ownerId]);
    assert.equal(tokens.rows.length, 0, 'all of the owner\u2019s portal tokens are deleted by the reset');
    const meAfter = await app.inject({
      method: 'GET', url: '/api/portal/me', headers: { authorization: `Bearer ${liveToken}` },
    });
    assert.equal(meAfter.statusCode, 401, 'the pre-reset token no longer authenticates');
  });

  it('(g) B-M4: reset on the DEMO location is refused and changes nothing', async () => {
    const demoLoc = '00000000-0000-4000-8000-00000000de00';
    await query(
      `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency, demo, tier)
       VALUES ($1,$2,'square',$3,$3,'Demo Diner','CAD',true,'base')`,
      [demoLoc, 'm-fb2-admin', `SQ-${demoLoc}`],
    );
    const { hashPassword } = await import('../src/crypto.js');
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id, must_change_password)
       VALUES ($1,'demo-owner@idem.example',$2,'owner',$3,false)`,
      ['00000000-0000-4000-8000-0000000000d1', await hashPassword('demo-pass-123'), demoLoc],
    );
    const res = await app.inject({
      method: 'POST', url: `/api/admin/locations/${demoLoc}/reset-owner-password`,
      headers: { authorization: `Bearer ${adminToken}` }, payload: {},
    });
    assert.equal(res.statusCode, 403, res.payload);
    assert.equal(JSON.parse(res.payload).code, 'demo_location');
    // The published demo login still works exactly as before.
    const login = await portalLogin('demo-owner@idem.example', 'demo-pass-123');
    assert.equal(login.statusCode, 200, 'the demo owner password is untouched');
  });

  it('(h) B-L6: same key + DIFFERENT body 409s; same key + same body still resolves', async () => {
    const first = await createRestaurant(
      { name: 'Fingerprint Bistro', owner_email: 'owner@fp.example', tier: 'base', plan: 'commission', table_count: 2 },
      'fb2-key-fp',
    );
    assert.equal(first.statusCode, 200, first.payload);
    const fpRow = await query<any>(`SELECT request_fingerprint FROM provisioning_keys WHERE key = 'fb2-key-fp'`);
    assert.ok(fpRow.rows[0].request_fingerprint, 'the fingerprint is stored with the key');

    const different = await createRestaurant(
      { name: 'A Different Restaurant', owner_email: 'owner@fp.example', tier: 'base', plan: 'commission', table_count: 2 },
      'fb2-key-fp',
    );
    assert.equal(different.statusCode, 409, different.payload);
    assert.equal(JSON.parse(different.payload).code, 'idempotency_key_reused',
      'a key reused with a different body is refused, not silently resolved');

    const same = await createRestaurant(
      { name: 'Fingerprint Bistro', owner_email: 'owner@fp.example', tier: 'base', plan: 'commission', table_count: 2 },
      'fb2-key-fp',
    );
    assert.equal(same.statusCode, 200, same.payload);
    assert.equal(JSON.parse(same.payload).alreadyExisted, true, 'the true lost-response retry still resolves');

    // A legacy key (recorded before migration 043, NULL fingerprint)
    // keeps the historical resolve-to-existing behaviour.
    const legacy = await createRestaurant(
      { name: 'Legacy Bistro', owner_email: 'owner@legacy.example', tier: 'base', plan: 'commission' },
    );
    assert.equal(legacy.statusCode, 200, legacy.payload);
    const legacyLoc = JSON.parse(legacy.payload).location_id as string;
    await query(
      `INSERT INTO provisioning_keys(key, location_id, request_fingerprint) VALUES ('fb2-key-legacy', $1, NULL)`,
      [legacyLoc],
    );
    const legacyRetry = await createRestaurant(
      { name: 'Anything At All', owner_email: 'someone-else@example.com', tier: 'starter', plan: 'subscription' },
      'fb2-key-legacy',
    );
    assert.equal(legacyRetry.statusCode, 200, legacyRetry.payload);
    assert.equal(JSON.parse(legacyRetry.payload).location_id, legacyLoc,
      'a NULL-fingerprint (pre-043) key still resolves to its location');
  });

  it('(i) B-L1: migration 042 backfills a ~72h expiry onto legacy must-change rows only', async () => {
    const { readFile } = await import('node:fs/promises');
    const sql = await readFile(new URL('../migrations/042_temp_password_expiry_backfill.sql', import.meta.url), 'utf8');
    const { hashPassword } = await import('../src/crypto.js');
    const pw = await hashPassword('legacy-pass-123');
    // A legacy row: must-change with NO expiry (the pre-039 shape).
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id, must_change_password, temp_password_expires_at)
       VALUES ('00000000-0000-4000-8000-0000000000e1','legacy@idem.example',$1,'owner',$2,true,NULL)`,
      [pw, locationId],
    );
    // A settled row: not must-change, NULL expiry — must stay NULL.
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id, must_change_password, temp_password_expires_at)
       VALUES ('00000000-0000-4000-8000-0000000000e2','settled@idem.example',$1,'owner',$2,false,NULL)`,
      [pw, locationId],
    );
    // R2-L4: a must-change owner on the DEMO location (inserted by test
    // (g)) must NOT gain an expiry — both recovery paths are
    // demo-guarded, so an expiring demo temp password is a permanent
    // lockout of the published demo login.
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id, must_change_password, temp_password_expires_at)
       VALUES ('00000000-0000-4000-8000-0000000000e3','demo-legacy@idem.example',$1,'owner','00000000-0000-4000-8000-00000000de00',true,NULL)`,
      [pw],
    );
    // Apply the migration body exactly as the runner would (comments
    // stripped, statements split on ';').
    const statements = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n')
      .split(';').map((s) => s.trim()).filter(Boolean);
    for (const stmt of statements) await query(stmt);
    const legacy = await query<any>(`SELECT temp_password_expires_at FROM portal_users WHERE email = 'legacy@idem.example'`);
    assert.ok(legacy.rows[0].temp_password_expires_at, 'the legacy must-change row gained an expiry');
    const hrs = hoursFromNow(legacy.rows[0].temp_password_expires_at);
    assert.ok(hrs > 71 && hrs < 73, `backfilled expiry ~72h out (got ${hrs.toFixed(2)}h)`);
    const settled = await query<any>(`SELECT temp_password_expires_at FROM portal_users WHERE email = 'settled@idem.example'`);
    assert.equal(settled.rows[0].temp_password_expires_at, null, 'settled rows are untouched');
    const demoLegacy = await query<any>(`SELECT temp_password_expires_at FROM portal_users WHERE email = 'demo-legacy@idem.example'`);
    assert.equal(demoLegacy.rows[0].temp_password_expires_at, null, 'R2-L4: demo-location rows are excluded from the backfill');
  });

  it('(j) R2-L2: /api/admin/health surfaces orphaned Square subscriptions', async () => {
    await query(
      `INSERT INTO billing_settings(key, value) VALUES ('orphaned_subscription:SUB-ORPH-HEALTH', $1)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
      [JSON.stringify({
        orphaned_subscription_id: 'SUB-ORPH-HEALTH',
        replacement_subscription_id: 'SUB-NEW',
        location_id: 'loc-health-orphan',
        failed_at: '2026-12-10T00:00:00.000Z',
      })],
    );
    const noAuth = await app.inject({ method: 'GET', url: '/api/admin/health' });
    assert.equal(noAuth.statusCode, 401, 'health stays founder-only');
    const res = await app.inject({
      method: 'GET', url: '/api/admin/health', headers: { authorization: `Bearer ${adminToken}` },
    });
    assert.equal(res.statusCode, 200, res.payload);
    const body = JSON.parse(res.payload);
    assert.ok(Array.isArray(body.orphaned_subscriptions), 'orphans are part of the health payload');
    const mine = body.orphaned_subscriptions.find(
      (o: Record<string, string>) => o.orphaned_subscription_id === 'SUB-ORPH-HEALTH',
    );
    assert.ok(mine, 'the persisted orphan is visible without SQL');
    assert.equal(mine.location_id, 'loc-health-orphan');
  });
});
