// Fix Batch 2 (worker W9) tests: oauth.ts + webhooks.ts.
//
//  FPA-09 M1  Square OAuth is bound to the starting browser: /start sets a
//             nonce cookie (HttpOnly, SameSite=Lax, oauth path, short
//             max-age); the callback requires the cookie nonce to match
//             the state's nonce — missing/wrong cookie -> 403, the state
//             is consumed, and NOTHING is exchanged or bound. The correct
//             cookie completes the flow, pending-merchant binding included.
//  FPA-09 M2  generic check.closed no longer closes on the payload alone:
//             it re-fetches the check via the adapter and closes only when
//             remainingCents === 0; a ref shared by OPEN checks of several
//             tenants closes NONE of them.
//  FPA-14 M1  (oauth leg) non-Square POS types are offered / accepted for
//             onboarding only when isPosEnabled() (POS_ENABLED_TYPES,
//             default Square-only) enables them.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-oauth.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = 'test-token';
process.env.SQUARE_APP_ID = process.env.SQUARE_APP_ID || 'sq0idp-test-app';
process.env.SQUARE_APP_SECRET = ['sq', 'app', 'secret', 'test'].join('-');
process.env.SHOPIFY_WEBHOOK_SECRET = 'shopify-test-secret';
delete process.env.POS_ENABLED_TYPES; // FPA-14 default posture: Square only
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { buildApp } = await import('../src/index.js');
const { hashPassword, encryptSecret } = await import('../src/crypto.js');
const { hashToken } = await import('../src/routes/portal.js');
const { shopifyAdapter } = await import('../src/services/pos/shopify.js');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let app: any;
const STAFF = { authorization: 'Bearer test-token' };
const SQ_MERCHANT = 'SQMERCH-FB2';

// ---- fetch mock: Square OAuth + Clover validation only --------------------
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const origFetch = globalThis.fetch;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function jsonRes(status: number, body: any) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).fetch = async (input: any) => {
  const url = String(typeof input === 'string' ? input : (input?.url ?? ''));
  if (url.includes('/oauth2/token')) {
    return jsonRes(200, {
      access_token: 'sq-access-fb2',
      refresh_token: 'sq-refresh-fb2',
      merchant_id: SQ_MERCHANT,
      expires_at: '2027-01-01T00:00:00Z',
    });
  }
  if (url.includes('/v2/merchants/me')) return jsonRes(200, { merchant: { id: SQ_MERCHANT, business_name: 'FB2 Square Biz' } });
  if (url.includes('/v2/locations')) return jsonRes(200, { locations: [{ id: 'SQLOC-FB2', name: 'FB2 Bistro', currency: 'CAD' }] });
  if (url.includes('clover.com')) return jsonRes(200, { elements: [] });
  throw new Error(`unexpected fetch in fb2 test: ${url}`);
};

// ---- OAuth fixtures: a founder-provisioned (pending-merchant) location ----
const PENDING_MERCHANT = randomUUID();
const FB2_LOCATION = randomUUID();
const OWNER_PLAIN_TOKEN = 'fb2-owner-token-plain';

async function seedOauth() {
  await query(
    `INSERT INTO merchants(id, pos_type, external_merchant_ref, square_merchant_id, access_token_enc, refresh_token_enc)
     VALUES ($1,'square','pending-fb2-1','pending-fb2-1','','')`,
    [PENDING_MERCHANT],
  );
  await query(
    `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency)
     VALUES ($1,$2,'square',NULL,'PENDING-LOC-FB2','FB2 Bistro','CAD')`,
    [FB2_LOCATION, PENDING_MERCHANT],
  );
  const userId = randomUUID();
  await query(
    `INSERT INTO portal_users(id, email, password_hash, role, location_id) VALUES ($1,'owner@fb2.test',$2,'owner',$3)`,
    [userId, await hashPassword('Fb2Pass-123'), FB2_LOCATION],
  );
  await query(`INSERT INTO portal_tokens(token_hash, user_id, expires_at) VALUES ($1,$2, now() + interval '30 days')`, [
    hashToken(OWNER_PLAIN_TOKEN),
    userId,
  ]);
}

async function startFlow(): Promise<{ state: string; cookiePair: string; cookieName: string; setCookie: string }> {
  const res = await app.inject({
    method: 'POST', url: '/api/oauth/start',
    headers: { authorization: `Bearer ${OWNER_PLAIN_TOKEN}` },
    payload: {},
  });
  assert.equal(res.statusCode, 200, res.payload);
  const raw = res.headers['set-cookie'];
  const setCookie = (Array.isArray(raw) ? raw.join('\n') : String(raw ?? ''));
  // FB2-C L2: the cookie is named per state (st_oauth_nonce_<hash>).
  const m = /(st_oauth_nonce_[0-9a-f]+)=([^;\n]+)/.exec(setCookie);
  assert.ok(m, `per-state nonce cookie set (got: ${setCookie})`);
  const state = new URL(JSON.parse(res.payload).url as string).searchParams.get('state');
  assert.ok(state);
  return { state: state as string, cookiePair: `${m[1]}=${m[2]}`, cookieName: m[1], setCookie };
}

async function assertNothingBound() {
  const merch = await query(`SELECT id FROM merchants WHERE external_merchant_ref = $1`, [SQ_MERCHANT]);
  assert.equal(merch.rowCount, 0, 'authorizing merchant must not be created');
  const loc = await query<{ merchant_id: string }>(`SELECT merchant_id FROM locations WHERE id = $1`, [FB2_LOCATION]);
  assert.equal(loc.rows[0].merchant_id, PENDING_MERCHANT, 'location must stay bound to the pending merchant');
  const creds = await query(`SELECT id FROM pos_credentials`);
  assert.equal(creds.rowCount, 0, 'no POS credential may be stored');
}

// ---- Shopify webhook fixtures ---------------------------------------------
// The route logic under test resolves the check's POS context and calls
// adapter.getCheckDetail; the stub stands in for the POS read so each
// scenario controls the settlement figure (remainingCents) directly.
const remainingByRef = new Map<string, number>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const origGetCheckDetail = (shopifyAdapter as any).getCheckDetail;

// Stored refs are the composite "<shop>:<draftId>" form the Shopify
// adapter mints (FPA-14 M3: parseWebhookEvent builds it from the
// X-Shopify-Shop-Domain header + the payload's draft_order.id).
const SHOP = 'tenant.myshopify.com';
const compositeRef = (draftId: string) => `${SHOP}:${draftId}`;

async function seedShopifyTenant(draftId: string): Promise<{ checkId: string; tableId: string }> {
  const merchantId = randomUUID();
  const locationId = randomUUID();
  const tableId = randomUUID();
  const checkId = randomUUID();
  await query(
    `INSERT INTO merchants(id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
     VALUES ($1,'shopify',$2,'','')`,
    [merchantId, `shop-${draftId}-${randomUUID().slice(0, 8)}`],
  );
  await query(
    `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency)
     VALUES ($1,$2,'shopify',$3,$4,$5,'CAD')`,
    [locationId, merchantId, SHOP, `sqloc-${randomUUID()}`, `FB2 ${draftId}`],
  );
  await query(
    `INSERT INTO pos_credentials(id, merchant_id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
     VALUES ($1,$2,'shopify',$3,$4,$5)`,
    [randomUUID(), merchantId, SHOP, encryptSecret('shpat-fb2'), encryptSecret('')],
  );
  await query(`INSERT INTO tables(id, location_id, name, qr_token, state) VALUES ($1,$2,'T1',$3,'SEATED')`, [
    tableId, locationId, `tok-${draftId}-${randomUUID().slice(0, 8)}`,
  ]);
  await query(
    `INSERT INTO checks(id, table_id, location_id, pos_type, external_check_ref, merchant_id, state, total_cents, currency)
     VALUES ($1,$2,$3,'shopify',$4,$5,'OPEN',2500,'CAD')`,
    [checkId, tableId, locationId, compositeRef(draftId), merchantId],
  );
  return { checkId, tableId };
}

function shopifyClosedEvent(webhookId: string, draftId: string) {
  const raw = JSON.stringify({ id: webhookId, draft_order: { id: draftId } });
  const sig = createHmac('sha256', 'shopify-test-secret').update(raw, 'utf8').digest('base64');
  return app.inject({
    method: 'POST', url: '/api/webhooks/shopify',
    headers: {
      'content-type': 'application/json',
      'x-shopify-hmac-sha256': sig,
      'x-shopify-topic': 'orders/create',
      'x-shopify-webhook-id': webhookId,
      'x-shopify-shop-domain': SHOP,
    },
    payload: raw,
  });
}

before(async () => {
  await migrate();
  await seedOauth();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (shopifyAdapter as any).getCheckDetail = async (checkId: string) => ({
    id: checkId,
    items: [],
    tenders: [],
    totalCents: 2500,
    remainingCents: remainingByRef.get(checkId) ?? 0,
    currency: 'CAD',
    state: 'CLOSED' as const,
  });
  app = await buildApp();
  await app.ready();
});

after(async () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (shopifyAdapter as any).getCheckDetail = origGetCheckDetail;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).fetch = origFetch;
  await app.close();
});

describe('FPA-09 M1: Square OAuth browser binding', () => {
  it('/start sets the nonce cookie: HttpOnly, SameSite=Lax, oauth path, 10-minute max-age', async () => {
    const { setCookie } = await startFlow();
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    assert.match(setCookie, /Path=\/api\/oauth/);
    assert.match(setCookie, /Max-Age=600/);
  });

  it('callback WITHOUT the cookie -> 403, nothing bound, state consumed', async () => {
    const { state, cookiePair } = await startFlow();
    const res = await app.inject({ method: 'GET', url: `/api/oauth/callback?code=TESTCODE&state=${state}` });
    assert.equal(res.statusCode, 403, res.payload);
    await assertNothingBound();
    // The state was consumed by the failed attempt: even the legitimate
    // browser presenting the right cookie now gets an invalid-state 400.
    const replay = await app.inject({
      method: 'GET', url: `/api/oauth/callback?code=TESTCODE&state=${state}`,
      headers: { cookie: cookiePair },
    });
    assert.equal(replay.statusCode, 400, replay.payload);
    await assertNothingBound();
  });

  it('callback with the WRONG cookie -> 403 and nothing bound', async () => {
    const { state, cookieName } = await startFlow();
    const res = await app.inject({
      method: 'GET', url: `/api/oauth/callback?code=TESTCODE&state=${state}`,
      headers: { cookie: `${cookieName}=deadbeefdeadbeef` },
    });
    assert.equal(res.statusCode, 403, res.payload);
    await assertNothingBound();
  });

  it('callback with the CORRECT cookie completes the flow and binds the pending location', async () => {
    const { state, cookiePair } = await startFlow();
    const res = await app.inject({
      method: 'GET', url: `/api/oauth/callback?code=TESTCODE&state=${state}`,
      headers: { cookie: cookiePair },
    });
    assert.equal(res.statusCode, 200, res.payload);
    const body = JSON.parse(res.payload);
    assert.equal(body.bound_location_id, FB2_LOCATION);
    assert.equal(body.bound_square_location_id, 'SQLOC-FB2');
    const loc = await query<{ merchant_id: string; square_location_id: string }>(
      `SELECT merchant_id, square_location_id FROM locations WHERE id = $1`, [FB2_LOCATION],
    );
    assert.equal(loc.rows[0].square_location_id, 'SQLOC-FB2');
    const merch = await query<{ id: string }>(`SELECT id FROM merchants WHERE external_merchant_ref = $1`, [SQ_MERCHANT]);
    assert.equal(merch.rowCount, 1, 'authorizing merchant created');
    assert.equal(loc.rows[0].merchant_id, merch.rows[0].id, 'location rebound to the authorizing merchant');
    const pending = await query(`SELECT id FROM merchants WHERE id = $1`, [PENDING_MERCHANT]);
    assert.equal(pending.rowCount, 0, 'pending placeholder merchant retired');
    const creds = await query(`SELECT id FROM pos_credentials WHERE merchant_id = $1 AND pos_type = 'square'`, [merch.rows[0].id]);
    assert.equal(creds.rowCount, 1, 'credential stored for the authorizing merchant');
  });

  it('FB2-C L2: a second /start does NOT clobber the first flow\'s cookie — both flows keep their own nonce cookie', async () => {
    const a = await startFlow();
    const b = await startFlow();
    assert.notEqual(a.cookieName, b.cookieName, 'each state gets its own cookie name');
    // The browser now holds BOTH cookies (as it would after two /start
    // calls); the FIRST flow's callback must still match its own nonce.
    const res = await app.inject({
      method: 'GET', url: `/api/oauth/callback?code=TESTCODE&state=${a.state}`,
      headers: { cookie: `${a.cookiePair}; ${b.cookiePair}` },
    });
    assert.equal(res.statusCode, 200, res.payload);
  });

  it('FB2-C L2: a completed callback clears its nonce cookie (Max-Age=0)', async () => {
    const { state, cookiePair, cookieName } = await startFlow();
    const res = await app.inject({
      method: 'GET', url: `/api/oauth/callback?code=TESTCODE&state=${state}`,
      headers: { cookie: cookiePair },
    });
    assert.equal(res.statusCode, 200, res.payload);
    const raw = res.headers['set-cookie'];
    const setCookie = (Array.isArray(raw) ? raw.join('\n') : String(raw ?? ''));
    assert.ok(setCookie.includes(`${cookieName}=;`), `the callback clears ${cookieName} (got: ${setCookie})`);
    assert.match(setCookie, /Max-Age=0/);
  });

});

describe('FPA-09 M2: generic check.closed settlement re-verification + tenant scoping', () => {
  it('check.closed with remaining > 0 does NOT close; once settled it closes and flips the table', async () => {
    const { checkId, tableId } = await seedShopifyTenant('9101');
    remainingByRef.set(compositeRef('9101'), 2500);
    const r1 = await shopifyClosedEvent('wh-fb2-unpaid-1', '9101');
    assert.equal(r1.statusCode, 200, r1.payload);
    let c = await query<{ state: string }>(`SELECT state FROM checks WHERE id = $1`, [checkId]);
    assert.equal(c.rows[0].state, 'OPEN', 'unsettled check stays open despite the check.closed claim');
    let t = await query<{ state: string }>(`SELECT state FROM tables WHERE id = $1`, [tableId]);
    assert.equal(t.rows[0].state, 'SEATED');

    remainingByRef.set(compositeRef('9101'), 0);
    const r2 = await shopifyClosedEvent('wh-fb2-unpaid-2', '9101');
    assert.equal(r2.statusCode, 200, r2.payload);
    c = await query<{ state: string }>(`SELECT state FROM checks WHERE id = $1`, [checkId]);
    assert.equal(c.rows[0].state, 'COMPLETED', 'fully settled check closes');
    t = await query<{ state: string }>(`SELECT state FROM tables WHERE id = $1`, [tableId]);
    assert.equal(t.rows[0].state, 'PAID');
  });

  it('FB2-C L6: check.closed with an OVERPAID bill (remaining < 0) closes — settled is <= 0, not === 0', async () => {
    const { checkId, tableId } = await seedShopifyTenant('9301');
    remainingByRef.set(compositeRef('9301'), -500); // overpaid by $5.00
    const res = await shopifyClosedEvent('wh-fb2-overpaid-1', '9301');
    assert.equal(res.statusCode, 200, res.payload);
    const c = await query<{ state: string }>(`SELECT state FROM checks WHERE id = $1`, [checkId]);
    assert.equal(c.rows[0].state, 'COMPLETED', 'an overpaid check is settled and must not be stranded open');
    const t = await query<{ state: string }>(`SELECT state FROM tables WHERE id = $1`, [tableId]);
    assert.equal(t.rows[0].state, 'PAID');
  });

  it('check.closed for a ref shared by two tenants OPEN checks closes NONE of them', async () => {
    const a = await seedShopifyTenant('9201');
    const b = await seedShopifyTenant('9201');
    remainingByRef.set(compositeRef('9201'), 0); // even fully "settled", the ref is ambiguous
    const res = await shopifyClosedEvent('wh-fb2-shared-1', '9201');
    assert.equal(res.statusCode, 200, res.payload);
    for (const tenant of [a, b]) {
      const c = await query<{ state: string }>(`SELECT state FROM checks WHERE id = $1`, [tenant.checkId]);
      assert.equal(c.rows[0].state, 'OPEN', 'ambiguous ref: no tenant check may be closed');
      const t = await query<{ state: string }>(`SELECT state FROM tables WHERE id = $1`, [tenant.tableId]);
      assert.equal(t.rows[0].state, 'SEATED', 'ambiguous ref: no table may be flipped');
    }
  });
});

describe('FPA-14 M1 (oauth leg): POS enablement gate', () => {
  it('pos-types offers no disabled non-Square type by default', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/oauth/pos-types', headers: STAFF });
    assert.equal(res.statusCode, 200, res.payload);
    const types = JSON.parse(res.payload).pos_types as string[];
    assert.deepEqual(types, [], 'default POS_ENABLED_TYPES enables Square only, so nothing is offered');
  });

  it('manual-token rejects a disabled POS type with 400 and stores nothing', async () => {
    for (const posType of ['shopify', 'touchbistro']) {
      const res = await app.inject({
        method: 'POST', url: '/api/oauth/manual-token', headers: STAFF,
        payload: {
          pos_type: posType, external_merchant_ref: `FB2-DISABLED-${posType}`, location_ref: 'LOC1',
          location_name: 'Disabled Place', access_token: 'tok-12345678',
        },
      });
      assert.equal(res.statusCode, 400, res.payload);
      assert.match(res.payload, /not enabled for onboarding/);
      const merch = await query(`SELECT id FROM merchants WHERE external_merchant_ref = $1`, [`FB2-DISABLED-${posType}`]);
      assert.equal(merch.rowCount, 0, 'no merchant row for a rejected type');
    }
  });

  it('a type enabled via POS_ENABLED_TYPES is offered and passes the manual-token gate', async () => {
    process.env.POS_ENABLED_TYPES = 'square,clover';
    try {
      const offered = await app.inject({ method: 'GET', url: '/api/oauth/pos-types', headers: STAFF });
      assert.equal(offered.statusCode, 200, offered.payload);
      assert.deepEqual(JSON.parse(offered.payload).pos_types, ['clover']);
      const res = await app.inject({
        method: 'POST', url: '/api/oauth/manual-token', headers: STAFF,
        payload: {
          pos_type: 'clover', external_merchant_ref: 'FB2-CLOVER-OK', location_ref: 'FB2-CLOVER-OK',
          location_name: 'Enabled Clover', access_token: 'tok-12345678',
        },
      });
      assert.equal(res.statusCode, 200, res.payload);
      assert.equal(JSON.parse(res.payload).pos_type, 'clover');
    } finally {
      delete process.env.POS_ENABLED_TYPES;
    }
  });
});
