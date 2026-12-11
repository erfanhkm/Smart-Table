// Fix Batch 2 — NLC addendum (NEEDS-LIVE-CHECK resolutions, 2026-12-09).
//
// Proves:
//  FPA-12 M1  assertSquareId accepts every genuine Square id family the app
//             handles — including the colon-prefixed native shapes
//             `ccof:…` (card on file) and `inv:…` (invoice) that the old
//             allow-list rejected, proven with the ids minted live in the
//             Square sandbox during the NLC investigation — while still
//             rejecting garbage (empty / whitespace / control chars /
//             slashes / dots / extra colons / non-strings / over-length)
//             before any network call. Behavioural leg: disablePlatformCard
//             and retrievePlatformInvoice now REACH the (mocked) network
//             with a real-shaped id instead of throwing locally.
//  FPA-12 M2  the OAuth authorize URL requests ITEMS_READ (required by
//             Square's permissions reference for POST /v2/catalog/search,
//             the menu pull) and the full scope list is pinned exactly.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-nlc-addendum.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.PG_MEM = '1';
process.env.SQUARE_ACCESS_TOKEN = 'test-platform-token';
process.env.SQUARE_APP_ID = 'sq0idp-test';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const {
  assertSquareId, disablePlatformCard, retrievePlatformInvoice, squareAuthorizeUrl,
} = await import('../src/square.js');

// ---- fetch mock -------------------------------------------------------------
function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

const fetchCalls: { url: string; method: string }[] = [];
const realFetch = globalThis.fetch;

before(() => {
  globalThis.fetch = (async (input: unknown, init?: { method?: string }) => {
    const url = String(input);
    fetchCalls.push({ url, method: init?.method ?? 'GET' });
    if (url.includes('/v2/invoices/')) {
      return json({ invoice: { id: 'inv:0-ChD9iaq-N8wcaDh969X23OTDEPQK', status: 'DRAFT' } });
    }
    return json({});
  }) as typeof fetch;
});

after(() => {
  globalThis.fetch = realFetch;
});

// Ids minted live in the Square sandbox during the NLC investigation
// (NLC-REPORT.md, FPA-12 M1 / L4 / L6) plus Square's documented examples.
const GENUINE: { label: string; id: string }[] = [
  { label: 'location_id', id: 'LVHVKRK3399JR' }, // Sample Bistro sandbox location
  { label: 'location_id', id: 'L8GA0Z55369DZ' }, // platform sandbox location
  { label: 'order_id', id: 'GmD3OJVfGvqjeBXQuxY0V4YYTiOZY' }, // minted, NLC L4
  { label: 'order_id', id: 'CnLXOaknhGsBSSo7og67iNC5Ci4F' }, // v0.10.12 deploy proof bill
  { label: 'payment_id', id: 'awEpcCcsKfalzMTR4JkFhPHuIsFZY' }, // minted, NLC L4
  { label: 'payment_id', id: 'glHYRIozykzqofvHocsmjxgXdNeZY' }, // minted, NLC L6
  { label: 'customer_id', id: '7H31NCTJQK8PCZXF54WPZ42ZBC' }, // minted, NLC M1
  { label: 'card_id', id: 'ccof:CA4SEGEvQdxwemXUnZZrmNt3ONQoAg' }, // minted, NLC M1
  { label: 'card_id', id: 'ccof:CBASELCu88X1d3cXbzsVYbaijC8' }, // Square docs example
  { label: 'invoice_id', id: 'inv:0-ChD9iaq-N8wcaDh969X23OTDEPQK' }, // minted, NLC M1
  { label: 'invoice_id', id: 'inv:0-ChDObyZFFSJJG3cr4G_pxL6nEK8M' }, // Square docs example
  // Subscription ids use the same unprefixed alphanumeric family as
  // orders/payments; representative shape.
  { label: 'subscription_id', id: 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4' },
];

const GARBAGE: unknown[] = [
  '', ' ', '   ', 'a b', 'ab\tc', 'ab\nc', 'ab\0c',
  '..', '../locations', '..%2F..%2Fv2%2Flocations', 'a/b', 'a\\b', 'a.b',
  'a?b', 'a#b', 'a:b:c', ':abc', 'abc:', 'ccof:', 'inv:', ':',
  'CCOF:abcDEF123', // uppercase prefix is not a Square-issued shape
  'pre fix:abc', // whitespace anywhere
  'x'.repeat(256), // over SQUARE_ID_MAX
  42, null, undefined, {}, ['abc'],
];

describe('FPA-12 M1 — Square id validation accepts genuine ids, rejects garbage', () => {
  it('accepts every genuine id family the app handles (incl. ccof:/inv:)', () => {
    for (const { label, id } of GENUINE) {
      assert.equal(assertSquareId(id, label), id, `${label} should pass: ${id}`);
    }
    // Boundary: exactly at the 255-char cap passes.
    assert.equal(assertSquareId('x'.repeat(255), 'id').length, 255);
  });

  it('still rejects garbage with a 400 invalid <label> before any network call', () => {
    for (const bad of GARBAGE) {
      assert.throws(
        () => assertSquareId(bad, 'card_id'),
        (e: unknown) => {
          const err = e as { statusCode?: number; message?: string };
          return err.statusCode === 400 && err.message === 'invalid card_id';
        },
        `should reject: ${JSON.stringify(bad)}`,
      );
    }
  });

  it('disablePlatformCard reaches the network with a real ccof: id', async () => {
    fetchCalls.length = 0;
    await disablePlatformCard('ccof:CA4SEGEvQdxwemXUnZZrmNt3ONQoAg');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].method, 'POST');
    assert.ok(
      fetchCalls[0].url.endsWith('/v2/cards/ccof%3ACA4SEGEvQdxwemXUnZZrmNt3ONQoAg/disable'),
      fetchCalls[0].url,
    );
  });

  it('retrievePlatformInvoice reaches the network with a real inv: id', async () => {
    fetchCalls.length = 0;
    const inv = await retrievePlatformInvoice('inv:0-ChD9iaq-N8wcaDh969X23OTDEPQK');
    assert.equal(inv?.status, 'DRAFT');
    assert.equal(fetchCalls.length, 1);
    assert.ok(
      fetchCalls[0].url.endsWith('/v2/invoices/inv%3A0-ChD9iaq-N8wcaDh969X23OTDEPQK'),
      fetchCalls[0].url,
    );
  });

  it('a garbage invoice id is refused locally — no network call is made', async () => {
    fetchCalls.length = 0;
    await assert.rejects(
      () => retrievePlatformInvoice('../v2/locations'),
      (e: unknown) => (e as { statusCode?: number }).statusCode === 400,
    );
    assert.equal(fetchCalls.length, 0);
  });
});

describe('FPA-12 M2 — OAuth scope list', () => {
  it('requests ITEMS_READ and exactly the audited scope set', () => {
    const url = squareAuthorizeUrl('state-nlc');
    assert.ok(url.includes('ITEMS_READ'), url);
    const scopeParam = new URL(url).searchParams.get('scope');
    assert.ok(scopeParam, url);
    const scopes = new Set(scopeParam.split(' '));
    assert.deepEqual(scopes, new Set([
      'ORDERS_READ',
      'ORDERS_WRITE',
      'PAYMENTS_READ',
      'PAYMENTS_WRITE',
      'PAYMENTS_WRITE_ADDITIONAL_RECIPIENTS',
      'ITEMS_READ',
      'MERCHANT_PROFILE_READ',
    ]));
  });
});
