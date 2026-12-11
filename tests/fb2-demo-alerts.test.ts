// Fix Batch 2 (W4) — FPA-04 M1/M2/M5 (pg-mem, inject; harness follows
// tests/service-alerts.test.ts and tests/demo-access.test.ts).
//
// Proves:
//  M1a. raiseServiceAlert MERGES a second same-(table, kind) signal into
//       the open alert ('merged', still one row, detail refreshed to the
//       latest signal) instead of dropping it.
//  M1b. Freeing a table auto-resolves its open alerts, so a later signal
//       creates a FRESH alert ('created') instead of being silenced.
//  M2.  Demo-location guard on: POST /api/tables, POST /api/tables/:id/free,
//       POST /api/tables/:id/link-check, and the PATCH /api/locations/:id
//       loyalty / QR-ordering branches — all 403 on a demo location, all
//       still working on a plain location.
//  M5.  The demo-access limiter keys on normalizeIp: five requests from
//       DIFFERENT addresses inside one IPv6 /64 exhaust the bucket, the
//       sixth is 429, and an address in a different /64 is unaffected.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-demo-alerts.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = 'fb2-staff-token-0123456789abcdef0123456789';
process.env.RESEND_API_KEY = 're_test_fb2';
process.env.RECEIPT_FROM_EMAIL = 'receipts@smarttablepay.com';
process.env.DEMO_ACCESS_NOTIFY_EMAIL = 'owner@example.com';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { encryptSecret } = await import('../src/crypto.js');
const { buildApp } = await import('../src/index.js');
const { raiseServiceAlert } = await import('../src/services/alerts.js');

const MERCHANT = 'm-fb2';
const LOC = 'loc-fb2-plain';
const DEMO_LOC = 'loc-fb2-demo';
const TBL = randomUUID();
const DEMO_TBL = randomUUID();

// The demo-access route emails via Resend; absorb it like
// tests/demo-access.test.ts does so nothing leaves the process.
const origFetch = globalThis.fetch;
function installFetch() {
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : (input as { url: string }).url;
    if (url.startsWith('https://api.resend.com/')) {
      return new Response(JSON.stringify({ id: 'email-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return origFetch(input as string, init);
  }) as typeof fetch;
}

async function seed() {
  await migrate();
  await query(`INSERT INTO merchants(id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
    VALUES ($1,'square','sq-merchant',$2,$3)`, [MERCHANT, encryptSecret('x'), encryptSecret('x')]);
  await query(`INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency, demo)
    VALUES ($1,$2,'square','SQFb2A','SQFb2A','Plain House','CAD',false)`, [LOC, MERCHANT]);
  await query(`INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency, demo)
    VALUES ($1,$2,'square','SQFb2B','SQFb2B','Demo House','CAD',true)`, [DEMO_LOC, MERCHANT]);
  await query(`INSERT INTO tables(id, location_id, name, qr_token, state) VALUES ($1,$2,'T1','tok-fb2-1','SEATED')`, [TBL, LOC]);
  await query(`INSERT INTO tables(id, location_id, name, qr_token, state) VALUES ($1,$2,'D1','tok-fb2-d1','SEATED')`, [DEMO_TBL, DEMO_LOC]);
}

describe('FB2 W4: FPA-04 M1/M2/M5', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  const staff = { authorization: `Bearer ${process.env.STAFF_API_TOKEN}` };
  before(async () => {
    installFetch();
    await seed();
    app = await buildApp({ logger: false });
  });
  after(async () => {
    await app.close();
    globalThis.fetch = origFetch;
  });

  it('M1a: a second signal merges into the open alert and refreshes its detail', async () => {
    assert.equal(
      await raiseServiceAlert({ locationId: LOC, tableId: TBL, kind: 'low_rating', rating: 2, comment: 'Slow service' }),
      'created',
    );
    const first = await query<{ created_at: string }>(
      `SELECT created_at FROM service_alerts WHERE table_id = $1 AND kind = 'low_rating'`,
      [TBL],
    );
    assert.equal(
      await raiseServiceAlert({ locationId: LOC, tableId: TBL, kind: 'low_rating', rating: 1, comment: 'Cold food too' }),
      'merged',
    );
    const rows = await query<{ rating: number; comment: string; status: string; created_at: string }>(
      `SELECT rating, comment, status, created_at FROM service_alerts WHERE table_id = $1 AND kind = 'low_rating'`,
      [TBL],
    );
    assert.equal(rows.rowCount, 1, 'merge must not insert a duplicate alert');
    assert.equal(rows.rows[0].status, 'open');
    assert.equal(rows.rows[0].rating, 1, 'detail refreshes to the latest signal');
    assert.equal(rows.rows[0].comment, 'Cold food too');
    assert.equal(
      new Date(rows.rows[0].created_at).getTime(), new Date(first.rows[0].created_at).getTime(),
      'FB2-C L1: created_at does NOT bump on merge — it is the alert\'s true age',
    );
    // A signal carrying no detail keeps the stored detail (COALESCE).
    assert.equal(await raiseServiceAlert({ locationId: LOC, tableId: TBL, kind: 'low_rating' }), 'merged');
    const after2 = await query<{ comment: string }>(
      `SELECT comment FROM service_alerts WHERE table_id = $1 AND kind = 'low_rating'`,
      [TBL],
    );
    assert.equal(after2.rows[0].comment, 'Cold food too');
    // A different kind is a different alert.
    assert.equal(await raiseServiceAlert({ locationId: LOC, tableId: TBL, kind: 'waiter_repeat' }), 'created');
  });

  it('FB2-C L1: a later HIGHER rating never softens the stored worst rating (LEAST merge)', async () => {
    // The M1a flow left an open low_rating alert at rating 1 on TBL.
    assert.equal(
      await raiseServiceAlert({ locationId: LOC, tableId: TBL, kind: 'low_rating', rating: 3, comment: 'Actually ok-ish' }),
      'merged',
    );
    const rows = await query<{ rating: number }>(
      `SELECT rating FROM service_alerts WHERE table_id = $1 AND kind = 'low_rating' AND status = 'open'`,
      [TBL],
    );
    assert.equal(rows.rows[0].rating, 1, 'the 1★ signal stands; a later 3★ must not overwrite it upward');
  });

  it('M1b: freeing the table auto-resolves its open alerts; the next signal creates fresh', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/tables/${TBL}/free`, headers: staff, payload: {} });
    assert.equal(res.statusCode, 200);
    const rows = await query<{ status: string; resolved_at: string | null }>(
      `SELECT status, resolved_at FROM service_alerts WHERE table_id = $1 ORDER BY kind`,
      [TBL],
    );
    assert.equal(rows.rowCount, 2);
    for (const r of rows.rows) {
      assert.equal(r.status, 'resolved');
      assert.ok(r.resolved_at, 'resolved_at is stamped');
    }
    assert.equal(
      await raiseServiceAlert({ locationId: LOC, tableId: TBL, kind: 'low_rating', rating: 3 }),
      'created',
      'after the free, a new signal must not be silenced by the old alert',
    );
  });

  it('M2: POST /api/tables is refused for a demo location, allowed for a plain one', async () => {
    const bad = await app.inject({
      method: 'POST', url: '/api/tables', headers: staff,
      payload: { location_id: DEMO_LOC, name: 'Sneaky' },
    });
    assert.equal(bad.statusCode, 403);
    assert.match(bad.body, /demo/);
    const cnt = await query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM tables WHERE location_id = $1 AND name = 'Sneaky'`,
      [DEMO_LOC],
    );
    assert.equal(cnt.rows[0].n, 0);

    const ok = await app.inject({
      method: 'POST', url: '/api/tables', headers: staff,
      payload: { location_id: LOC, name: 'Patio 9' },
    });
    assert.equal(ok.statusCode, 200);
  });

  it('M2: free and link-check are refused for a demo table', async () => {
    const free = await app.inject({ method: 'POST', url: `/api/tables/${DEMO_TBL}/free`, headers: staff, payload: {} });
    assert.equal(free.statusCode, 403);
    assert.match(free.body, /demo/);

    const link = await app.inject({
      method: 'POST', url: `/api/tables/${DEMO_TBL}/link-check`, headers: staff,
      payload: { external_check_id: 'SOME-CHECK-REF' },
    });
    assert.equal(link.statusCode, 403, 'guard fires before any POS call');
    assert.match(link.body, /demo/);
  });

  it('M2: PATCH location loyalty / QR-ordering branches are refused for a demo location', async () => {
    for (const payload of [
      { qr_ordering_enabled: true },
      { loyalty_enabled: true },
      { loyalty_visits_required: 5 },
      { loyalty_reward_text: 'Free dessert' },
    ]) {
      const res = await app.inject({ method: 'PATCH', url: `/api/locations/${DEMO_LOC}`, headers: staff, payload });
      assert.equal(res.statusCode, 403, `payload ${JSON.stringify(payload)} must be refused on demo`);
      assert.match(res.body, /demo/);
    }
    // Control: the same branches still work on a plain location.
    const ok = await app.inject({
      method: 'PATCH', url: `/api/locations/${LOC}`, headers: staff,
      payload: { loyalty_enabled: true, qr_ordering_enabled: true },
    });
    assert.equal(ok.statusCode, 200);
  });

  it('M5: the demo-access limiter buckets an IPv6 /64 as one client', async () => {
    const body = (n: number) => ({
      full_name: `Person ${n}`,
      restaurant_name: `Resto ${n}`,
      email: `person${n}@example.ca`,
      phone: '604-555-0100',
      city: 'Burnaby',
    });
    // Five distinct addresses, ONE /64 — the 5/hour bucket is shared.
    for (let i = 1; i <= 5; i++) {
      const res = await app.inject({
        method: 'POST', url: '/api/demo-access-requests',
        payload: body(i), remoteAddress: `2001:db8:85a3:1::${i}`,
      });
      assert.equal(res.statusCode, 200, `request ${i} from the /64 should pass`);
    }
    const sixth = await app.inject({
      method: 'POST', url: '/api/demo-access-requests',
      payload: body(6), remoteAddress: '2001:db8:85a3:1::99',
    });
    assert.equal(sixth.statusCode, 429, 'a sixth address in the same /64 must not mint a fresh bucket');
    // A different /64 is a different bucket.
    const other = await app.inject({
      method: 'POST', url: '/api/demo-access-requests',
      payload: body(7), remoteAddress: '2001:db8:85a3:2::1',
    });
    assert.equal(other.statusCode, 200);
  });
});
