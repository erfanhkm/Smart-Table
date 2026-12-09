// Final Pass Stage A — the 7 REAL High findings: regression tests.
//
//   FPA-02 H1  portal login limiter race: the peek-then-await-scrypt gap
//              let a parallel burst through. Behavioural: 20 parallel
//              wrong-password logins against one account must produce
//              exactly 10x 401 (admitted, failed) + 10x 429 (limited).
//   FPA-11 H1  reconcile closed checks on tip-INCLUSIVE tender sums.
//              Behavioural (pg-mem + Square fetch mock): a tender that
//              covers the bill only gross-of-tip must NOT close the
//              check; one that covers it net-of-tip must.
//   FPA-13 H1  Clover remaining computed from tip-inclusive tenders.
//              Behavioural (mocked Clover v3): remaining nets the tip.
//   FPA-16 H1  dashboard drawer read t.qr_token (excluded from the
//              overview payload). Source-shape over public/dashboard.
//   FPA-18 H1  guest wallets never rebuilt after the first total change
//              (debounce timer re-entered the debounce). Source-shape
//              + behavioural vm test (FIX-B1 R2 L3).
//   FPA-18 H2  receipt/loyalty bound to receipt?.payment_id (unset for
//              partial payers). Source-shape.
//   FPA-18 H3  order idempotency key's single signature-bound slot
//              abandoned an unresolved batch when the cart changed.
//              Source-shape.
//
// Run: PG_MEM=1 npx tsx --test tests/fpa-highs.test.ts
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID, randomBytes, scryptSync } from 'node:crypto';
import vm from 'node:vm';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = 'test-staff-token';
process.env.SQUARE_ACCESS_TOKEN = 'sq-test-token';
process.env.SQUARE_LOCATION_ID = 'SQLOC1';
process.env.SQUARE_ENV = 'sandbox';
process.env.ADMIN_USERNAME = 'admin';
process.env.ADMIN_PASSWORD_HASH = `scrypt$${randomBytes(16).toString('hex')}$${scryptSync('admin-pw', randomBytes(16), 64).toString('hex')}`;
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { query } = await import('../src/db.js');
const { migrate } = await import('../src/migrate.js');
const { buildApp } = await import('../src/index.js');
const { reconcilePendingPayments } = await import('../src/services/reconcile.js');
const { cloverAdapter } = await import('../src/services/pos/clover.js');
const { encryptSecret } = await import('../src/crypto.js');

const guestSrc = await readFile(new URL('../public/t/app.js', import.meta.url), 'utf8');
const dashSrc = await readFile(new URL('../public/dashboard/app.js', import.meta.url), 'utf8');

// ------------------------------------------------------------- FPA-18 H1 --
describe('FPA-18 H1 — wallet rebuilds call the build directly', () => {
  it('buildWallets exists and is the only assigner of walletState.key', () => {
    assert.ok(guestSrc.includes('async function buildWallets()'), 'buildWallets split out');
    const build = guestSrc.slice(
      guestSrc.indexOf('async function buildWallets()'),
      guestSrc.indexOf('function teardownWallets()'),
    );
    assert.equal(build.split('walletState.key = key').length - 1, 3,
      'all three key assignments (non-square, success, failure) live in the build');
    const outside = guestSrc.replace(build, '');
    assert.ok(!outside.includes('walletState.key = key'),
      'nothing outside the build assigns the built key');
  });

  it('the debounce timer calls buildWallets, never setupWallets', () => {
    const timer = guestSrc.slice(
      guestSrc.indexOf('walletState.timer = setTimeout'),
      guestSrc.indexOf('}, 600);'),
    );
    assert.ok(timer.includes('if (k && k !== walletState.key) buildWallets();'),
      'timer calls the build');
    assert.ok(!timer.includes('setupWallets();'), 'timer must not re-enter the debounce');
    assert.ok(timer.includes("walletState.pendingKey = ''"), 'pending key consumed');
  });

  it('the F8-4 finally re-check calls buildWallets', () => {
    const tail = guestSrc.slice(guestSrc.indexOf('F8-4: a total change'));
    assert.ok(tail.slice(0, 900).includes('buildWallets()'), 're-check builds directly');
  });

  it('FIX-B1 L1: setupWallets returns the immediate build so awaiters await it', () => {
    const setup = guestSrc.slice(
      guestSrc.indexOf('async function setupWallets()'),
      guestSrc.indexOf('async function buildWallets()'),
    );
    assert.ok(setup.includes('return buildWallets();'),
      'the first-build path returns the build promise instead of dropping it');
  });
});

// ------------------------------------------------------------- FPA-18 H2 --
describe('FPA-18 H2 — receipt/loyalty bind to the guest\'s own payment', () => {
  it('ownPayment derives from receipt, else order-matched lastPayment', () => {
    assert.ok(guestSrc.includes('function ownPayment()'), 'ownPayment helper exists');
    assert.ok(
      guestSrc.includes('lastPayment.order_id === check.square_order_id'),
      'lastPayment only counts when its order matches the current check',
    );
    assert.ok(guestSrc.includes('function ownPaymentId()'), 'ownPaymentId helper exists');
  });

  it('all three actions send ownPaymentId(); receipt?.payment_id is gone', () => {
    assert.equal(guestSrc.split('payment_id: ownPaymentId()').length - 1, 3,
      'loyalty + receipt-print + receipt-email all bind the own payment');
    assert.ok(!guestSrc.includes('receipt?.payment_id'), 'old receipt-only binding removed');
  });

  it('success screen gates receipt options and neutralizes the header without an own payment', () => {
    assert.ok(guestSrc.includes("ownPaymentId() ? renderReceiptOptions() : ''"),
      'receipt options hidden when there is no own payment');
    assert.ok(guestSrc.includes("mine ? t('paySuccess') : t('billSettled')"),
      'neutral Bill Settled header for a guest who never paid');
    assert.ok(guestSrc.includes("if (!loyaltyResult && !ownPaymentId()) return '';"),
      'loyalty form hidden without an own payment');
    assert.equal(guestSrc.split('billSettled:').length - 1, 5,
      'billSettled label exists in all five guest languages');
  });
});

// ------------------------------------------------------------- FPA-18 H3 --
describe('FPA-18 H3 — unresolved order batch is never abandoned', () => {
  it('the batch record carries items under its own storage key', () => {
    assert.ok(guestSrc.includes("localStorage.getItem('st_order_batch_' + tableToken)"),
      'batch record persisted per table');
    assert.ok(guestSrc.includes('function loadOrderBatch()'), 'batch loader exists');
    assert.ok(!guestSrc.includes('loadOrderKey'), 'single-slot key loader removed');
  });

  it('submitOrder resolves a stored batch before sending anything new', () => {
    const submit = guestSrc.slice(
      guestSrc.indexOf('async function submitOrder()'),
      guestSrc.indexOf("document.addEventListener('DOMContentLoaded'"),
    );
    assert.ok(submit.includes('resolveOrderBatch(stored)'), 'stored batch resolved first');
    assert.ok(submit.includes('subtractFromCart(stored.items)'),
      'landed batch items come out of the cart before the remainder send');
    assert.ok(guestSrc.includes('async function resolveOrderBatch(batch)'),
      'resolver re-sends under the original key');
  });
});

// ------------------------------------------------------------- FPA-16 H1 --
describe('FPA-16 H1 — dashboard drawer uses the authenticated checks route', () => {
  it('fetchTableBill goes through /api/checks/:ref via open_order_id', () => {
    const fn = dashSrc.slice(
      dashSrc.indexOf('async function fetchTableBill'),
      dashSrc.indexOf('function openDrawer'),
    );
    assert.ok(fn.includes('t.open_order_id'), 'driven by open_order_id');
    assert.ok(fn.includes('apiCall(`/api/checks/'), 'authenticated checks route');
    assert.ok(!fn.includes('t.qr_token'), 'no guest credential in the dashboard path');
  });

  it('recordCash posts the canonical ref with the location scope', () => {
    const fn = dashSrc.slice(
      dashSrc.indexOf('async function recordCash'),
      dashSrc.indexOf('/* -------------------------------------------------------\n * Waiter calls'),
    );
    assert.ok(fn.includes('bill.external_check_ref || bill.square_order_id'),
      'canonical POS ref preferred');
    assert.ok(fn.includes('location_id: locId()'),
      'location_id sent for shared-token scoping');
  });
});

// ------------------------------------------------------------- FPA-02 H1 --
describe('FPA-02 H1 — portal login limiter holds under a parallel burst', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  const EMAIL = 'fpa02@x.local';
  const EMAIL2 = 'fpa02-multi@x.local';

  before(async () => {
    await migrate();
    await query(
      `INSERT INTO merchants(id, pos_type, square_merchant_id, access_token_enc, refresh_token_enc)
       VALUES ('m-fpa02','square','sq-m-fpa02',$1,$2)`,
      [encryptSecret('x'), encryptSecret('x')],
    );
    await query(
      `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency)
       VALUES ('loc-fpa02','m-fpa02','square','SQFPA02','SQFPA02','FPA02 House','CAD')`,
    );
    const salt = randomBytes(16);
    const hash = `scrypt$${salt.toString('hex')}$${scryptSync('right-password', salt, 64).toString('hex')}`;
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id) VALUES ($1,$2,$3,'owner','loc-fpa02')`,
      [randomUUID(), EMAIL, hash],
    );
    const salt2 = randomBytes(16);
    const hash2 = `scrypt$${salt2.toString('hex')}$${scryptSync('right-password', salt2, 64).toString('hex')}`;
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id) VALUES ($1,$2,$3,'owner','loc-fpa02')`,
      [randomUUID(), EMAIL2, hash2],
    );
    app = await buildApp({ logger: false });
  });

  after(async () => { await app.close(); });

  it('20 parallel wrong-password logins yield exactly 10x 401 + 10x 429', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        app.inject({
          method: 'POST',
          url: '/api/portal/login',
          payload: { email: EMAIL, password: 'wrong-password' },
        }),
      ),
    );
    const codes = results.map((r: { statusCode: number }) => r.statusCode);
    assert.equal(codes.filter((c: number) => c === 401).length, 10,
      `exactly the limit is admitted to the password check (got ${codes.join(',')})`);
    assert.equal(codes.filter((c: number) => c === 429).length, 10,
      'the rest of the burst is rate-limited, not password-checked');
  });

  // FIX-B1 M4: the burst above shares ONE IP, so the per-IP in-flight
  // term alone could produce its 10/10 split. Here every request comes
  // from a DIFFERENT IP against ONE email — no IP bucket can bind
  // (each holds a single in-flight attempt), so only the per-EMAIL
  // in-flight term can cap admission at 10. If that term regressed,
  // every peek would see zero landed failures (scrypt still pending)
  // and all 20 would be admitted to the password check: 20x 401.
  it('FIX-B1 M4: a 20-way burst from 20 IPs against ONE email is capped by the per-email term', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        app.inject({
          method: 'POST',
          url: '/api/portal/login',
          remoteAddress: `198.51.100.${i + 1}`,
          payload: { email: EMAIL2, password: 'wrong-password' },
        }),
      ),
    );
    const codes = results.map((r: { statusCode: number }) => r.statusCode);
    assert.equal(codes.filter((c: number) => c === 401).length, 10,
      `per-email in-flight term admits exactly the limit (got ${codes.join(',')})`);
    assert.equal(codes.filter((c: number) => c === 429).length, 10,
      'the rest of the burst is refused by the per-email bucket, not any IP bucket');
  });
});

// ------------------------------------------------------------- FPA-11 H1 --
describe('FPA-11 H1 — reconcile nets tips out of tender coverage', () => {
  const origFetch = globalThis.fetch;
  const ids: Record<string, string> = {};

  // Square orders: ORDFPA1's only tender covers the bill gross-of-tip
  // (5200 incl. a 500 tip on a 5000 bill -> only 4700 toward the bill);
  // ORDFPA2's tender covers it net-of-tip (5500 incl. 500 tip).
  const ORDERS: Record<string, { total: number; tenders: { id: string; amount: number; tip: number }[] }> = {
    ORDFPA1: { total: 5000, tenders: [{ id: 'TF1', amount: 5200, tip: 500 }] },
    ORDFPA2: { total: 5000, tenders: [{ id: 'TF2', amount: 5500, tip: 500 }] },
  };

  async function seed(ref: string, tenderRef: string, amount: number, tip: number): Promise<void> {
    const locId = randomUUID();
    const tableId = randomUUID();
    const checkId = randomUUID();
    const payId = randomUUID();
    await query(
      `INSERT INTO locations(id, merchant_id, name, pos_type, demo, square_location_id) VALUES ($1,'m-fpa11',$2,'square',TRUE,$3)`,
      [locId, `Loc ${ref}`, `SQ-${ref}`],
    );
    await query(`INSERT INTO tables(id, location_id, name, qr_token, state) VALUES ($1,$2,'T1',$3,'PAYING')`,
      [tableId, locId, `tok-${ref}`]);
    await query(
      `INSERT INTO checks(id, location_id, table_id, pos_type, external_check_ref, state)
       VALUES ($1,$2,$3,'square',$4,'OPEN')`,
      [checkId, locId, tableId, ref],
    );
    await query(
      `INSERT INTO payments(id, check_id, amount_cents, tip_cents, status, idempotency_key, pos_tender_ref, created_at)
       VALUES ($1,$2,$3,$4,'PENDING',$5,$6, now() - interval '25 hours')`,
      [payId, checkId, amount, tip, `fpa11-${ref}`, tenderRef],
    );
    ids[ref] = payId;
    ids[`${ref}-check`] = checkId;
  }

  before(async () => {
    await migrate();
    // FIX-B1 I3: seed the merchant the locations below belong to —
    // the inserts used to pass only because pg-mem is lenient about
    // the unseeded merchant_id 'm-fpa11'.
    await query(
      `INSERT INTO merchants(id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
       VALUES ('m-fpa11','square','sq-m-fpa11',$1,$2)`,
      [encryptSecret('x'), encryptSecret('x')],
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).fetch = async (url: string) => {
      const m = /\/v2\/orders\/([^/?]+)/.exec(String(url));
      const o = m ? ORDERS[m[1]] : undefined;
      const body = o
        ? {
            order: {
              id: m![1], state: 'OPEN',
              total_money: { amount: o.total, currency: 'CAD' },
              tenders: o.tenders.map((t) => ({
                id: t.id, type: 'CARD',
                amount_money: { amount: t.amount, currency: 'CAD' },
                tip_money: { amount: t.tip, currency: 'CAD' },
              })),
            },
          }
        : { errors: [{ code: 'NOT_FOUND', detail: 'no order' }] };
      return new Response(JSON.stringify(body), { status: o ? 200 : 404, headers: { 'content-type': 'application/json' } });
    };
    await seed('ORDFPA1', 'TF1', 4700, 500);
    await seed('ORDFPA2', 'TF2', 5000, 500);
  });

  after(() => { globalThis.fetch = origFetch; });

  it('a tender covering only gross-of-tip does NOT close the check; net coverage does', async () => {
    await reconcilePendingPayments();
    const p1 = await query<{ status: string }>(`SELECT status FROM payments WHERE id = $1`, [ids.ORDFPA1]);
    assert.equal(p1.rows[0].status, 'AUTHORIZED',
      'FPA-11 H1: 4700 net toward a 5000 bill settles the payment but leaves the check open');
    const c1 = await query<{ state: string }>(`SELECT state FROM checks WHERE id = $1`, [ids['ORDFPA1-check']]);
    assert.equal(c1.rows[0].state, 'OPEN', 'check must stay OPEN — it is 300 short');

    const p2 = await query<{ status: string }>(`SELECT status FROM payments WHERE id = $1`, [ids.ORDFPA2]);
    assert.equal(p2.rows[0].status, 'COMPLETED', 'net-full coverage completes the payment');
    const c2 = await query<{ state: string }>(`SELECT state FROM checks WHERE id = $1`, [ids['ORDFPA2-check']]);
    assert.equal(c2.rows[0].state, 'COMPLETED', 'net-full coverage closes the check');
  });
});

// ------------------------------------------------------------- FPA-13 H1 --
describe('FPA-13 H1 — Clover remaining nets the tip out', () => {
  const origFetch = globalThis.fetch;

  before(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (globalThis as any).fetch = async (url: string) => {
      const s = String(url);
      const order = (id: string, amount: number, tipAmount: number) => ({
        id, state: 'open', total: 5000, currency: 'CAD',
        lineItems: { elements: [{ name: 'Steak', price: 5000 }] },
        payments: { elements: [{ id: 'p1', amount, tipAmount, tender: { label: 'Credit Card' } }] },
      });
      let body: unknown = { message: 'not found' };
      let status = 404;
      if (/\/orders\/ORDTIP\?/.test(s)) { body = order('ORDTIP', 4700, 500); status = 200; }
      if (/\/orders\/ORDFULL\?/.test(s)) { body = order('ORDFULL', 5000, 500); status = 200; }
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    };
  });

  after(() => { globalThis.fetch = origFetch; });

  it('a 4700 + 500-tip payment leaves 300 remaining on a 5000 order', async () => {
    const d = await cloverAdapter.getCheckDetail('M1:ORDTIP', 'oauth-token');
    assert.equal(d.tenders[0].amountCents, 5200, 'tender stays tip-inclusive (F2-13)');
    assert.equal(d.tenders[0].tipCents, 500, 'tip slice exposed');
    assert.equal(d.remainingCents, 300,
      'FPA-13 H1: remaining = total - (amount), the tip is not bill coverage');
  });

  it('a 5000 + 500-tip payment leaves 0 remaining', async () => {
    const d = await cloverAdapter.getCheckDetail('M1:ORDFULL', 'oauth-token');
    assert.equal(d.remainingCents, 0, 'net-full coverage settles the order');
  });
});

// ---------------------------------------------------------- FIX-B1 M4b --
// Behavioural coverage for the guest-page order-batch state machine.
// The suite has no jsdom/vm harness, so this builds the smallest one
// that works: the batch section of public/t/app.js (from the TTL
// constant through submitOrder) is evaluated VERBATIM in a node:vm
// context over stubbed storage/fetch/DOM-adjacent globals, and the
// scenarios drive the real submitOrder() through them. The ownPayment
// slice (FPA-18 H2) is evaluated the same way.
type FetchReply = { ok: boolean; status: number; json: () => Promise<unknown> };
const reply = (status: number, data: unknown = {}): FetchReply => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});
type OrderCall = { items: { menu_item_id: string; quantity: number }[]; idempotency_key: string };

const orderSlice = guestSrc.slice(
  guestSrc.indexOf('const ORDER_KEY_TTL_MS'),
  guestSrc.indexOf('function renderMenu()'),
);
const ownSlice = guestSrc.slice(
  guestSrc.indexOf('function ownPayment()'),
  guestSrc.indexOf('function renderSuccessState()'),
);

function makeGuestHarness() {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
    setItem: (k: string, v: string) => { store.set(k, String(v)); },
    removeItem: (k: string) => { store.delete(k); },
  };
  const sandbox: Record<string, unknown> = { localStorage: storage, sessionStorage: storage, console };
  const ctx = vm.createContext(sandbox);
  // Prelude: stand-ins for the page state/utilities the slice reads.
  // (Plain string concat — no nested template literals.)
  const prelude = [
    'let cart = {};',
    'let check = null;',
    'let ordering = false;',
    'let menuLoaded = true;',
    "let view = 'menu';",
    'let lastNotice = null;',
    "const tableToken = 'tok-vm';",
    'const setNotice = (text, kind, act) => { lastNotice = text ? { text: text, kind: kind || "err", act: act || null } : null; };',
    'const render = () => {};',
    'const t = (key) => key;',
    'const cartCount = () => Object.values(cart).reduce((a, b) => a + b, 0);',
    'let uuidCounter = 0;',
    "const uuid = () => '00000000-0000-4000-8000-' + String(++uuidCounter).padStart(12, '0');",
    "let fetchHandler = async () => { throw new Error('no fetch handler set'); };",
    'const fetchTimeout = (url, opts) => fetchHandler(url, opts);',
    'let receipt = null;',
    'let lastPayment = null;',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = {',
    '  submitOrder, loadOrderBatch, isDefinitiveOrderStatus, ownPaymentId, clearOrderBatch,',
    '  setCart(c) { cart = c; }, getCart() { return cart; },',
    '  setCheck(c) { check = c; }, getCheck() { return check; },',
    '  setReceipt(r) { receipt = r; }, setLastPayment(p) { lastPayment = p; },',
    '  setFetch(fn) { fetchHandler = fn; }, getNotice() { return lastNotice; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + orderSlice + '\n' + ownSlice + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (sandbox as any).__api;
  const BATCH_KEY = 'st_order_batch_tok-vm';
  return {
    api,
    calls: [] as OrderCall[],
    seedBatch(rec: Record<string, unknown>) { store.set(BATCH_KEY, JSON.stringify(rec)); },
    seedLegacy(rec: Record<string, unknown>) { store.set('st_order_key_tok-vm', JSON.stringify(rec)); },
    storedBatch(): Record<string, unknown> | null {
      const raw = store.get(BATCH_KEY);
      return raw ? JSON.parse(raw) : null;
    },
    // Install a scripted order endpoint: replies are consumed in
    // order; every call's parsed body is recorded.
    scriptFetch(replies: FetchReply[]) {
      const queue = [...replies];
      api.setFetch(async (_url: string, opts: { body: string }) => {
        this.calls.push(JSON.parse(opts.body) as OrderCall);
        const next = queue.shift();
        if (!next) throw new Error('unexpected extra order POST');
        if (next.status === 0) throw new Error('network down'); // scripted transport failure: reply(0)
        return next;
      });
    },
  };
}

describe('FIX-B1 — guest order-batch state machine (vm, real submitOrder)', () => {
  it('isDefinitiveOrderStatus follows the standing rule with the 409 exception', () => {
    const { api } = makeGuestHarness();
    for (const s of [400, 401, 403, 404, 410, 422]) {
      assert.equal(api.isDefinitiveOrderStatus(s), true, `${s} is definitive`);
    }
    for (const s of [200, 408, 409, 429, 500, 503]) {
      assert.equal(api.isDefinitiveOrderStatus(s), false, `${s} is NOT definitive`);
    }
  });

  it('H3: a landed resolve is subtracted and only the remainder goes out, under a fresh key', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 2 });
    h.scriptFetch([reply(200, { check: { id: 'c1' } }), reply(200, { check: { id: 'c2' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2, 'resolve first, remainder second');
    assert.equal(h.calls[0].idempotency_key, 'K1', 'resolve re-sends under the original key');
    assert.deepEqual(h.calls[0].items, [{ menu_item_id: 'A', quantity: 1 }]);
    assert.notEqual(h.calls[1].idempotency_key, 'K1', 'remainder goes out under a fresh key');
    assert.deepEqual(h.calls[1].items, [{ menu_item_id: 'B', quantity: 2 }], 'only the remainder is sent');
    assert.equal(h.api.getNotice()?.text, 'orderPartSent', 'L4: the guest is told part was already in');
    // (JSON round-trip: the replacement cart object lives in the vm realm.)
    assert.deepEqual(JSON.parse(JSON.stringify(h.api.getCart())), {}, 'cart cleared after a fully successful submit');
    assert.equal(h.storedBatch(), null, 'no unresolved batch remains');
  });

  it('H3: an unknown resolve aborts with the cart and the record intact', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(500)]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 1, 'nothing else is sent while the batch is unresolved');
    assert.deepEqual(h.api.getCart(), { A: 1, B: 1 }, 'cart untouched');
    assert.equal(h.api.getNotice()?.text, 'orderFailed', 'first unknown still reads as a plain failure');
    assert.equal(h.storedBatch()?.unknowns, 1, 'the unknown outcome is counted on the record');
  });

  it('M2: a 409 ("already being processed") is an unknown outcome, never a refusal', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(409)]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 1, 'no fresh send follows a 409');
    assert.ok(h.storedBatch(), 'the batch record survives a 409 — the order may still land');
    assert.deepEqual(h.api.getCart(), { A: 1, B: 1 }, 'cart untouched');
  });

  it('M2: the third unknown outcome switches to the dedicated ask-your-server notice', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 2 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(503)]);
    await h.api.submitOrder();
    assert.equal(h.storedBatch()?.unknowns, 3, 'counter reached the limit');
    assert.equal(h.api.getNotice()?.text, 'orderAskServer',
      'dedicated "may already be with the kitchen" notice, not the generic failure');
  });

  it('M1: a stored batch the guest has partly removed is NOT re-POSTed', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }, { menu_item_id: 'B', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1 }); // B was deliberately removed
    h.scriptFetch([]); // any POST is a bug
    await h.api.submitOrder();
    assert.equal(h.calls.length, 0, 'no re-POST of items the guest dropped');
    assert.equal(h.api.getNotice()?.text, 'orderAskServer', 'ask-your-server notice shown');
    assert.equal(h.api.getNotice()?.act, 'clear-order-batch',
      'R2 N-M2: the notice carries the one explicit exit — the server-confirmed clear control');
    assert.deepEqual(h.api.getCart(), { A: 1 }, 'cart left untouched');
    assert.ok(h.storedBatch(), 'record kept — the batch may still have landed');
  });

  it('M1: a batch survives the within-sitting check flip its own landed send causes', async () => {
    // The real server behaviour (QC round 1): the batch is stored
    // bound to the displayed check A; its send in fact LANDS — which
    // creates a NEW check B server-side — but the response is lost.
    // The next bill poll flips the displayed check to B while A is
    // still open. The record must SURVIVE that flip and resolve
    // under its original key; dropping it here reopens the FPA-18
    // H3 duplicate (intact cart out under a fresh key).
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: 'check-a', unknowns: 0 });
    h.api.setCheck({ id: 'check-b' }); // poll flipped to the check the landed send created
    assert.equal(h.api.loadOrderBatch()?.key, 'K1', 'record survives the flip');
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(200, { check: { id: 'check-b' } }), reply(200, { check: { id: 'check-b' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2, 'resolve first, remainder second');
    assert.equal(h.calls[0].idempotency_key, 'K1', 'resolve re-sends under the ORIGINAL key after the flip');
    assert.deepEqual(h.calls[0].items, [{ menu_item_id: 'A', quantity: 1 }]);
    assert.notEqual(h.calls[1].idempotency_key, 'K1', 'only the remainder goes out under a fresh key');
    assert.deepEqual(h.calls[1].items, [{ menu_item_id: 'B', quantity: 1 }], 'the landed items are not re-ordered');
    assert.equal(h.storedBatch(), null, 'no unresolved batch remains');
  });

  it('R2 N-M1: a flipped display alone is never grounds to drop the record', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: 'check-a', unknowns: 0 });
    h.api.setCheck({ id: 'check-b' });
    // There is no check-absence drop at all anymore (FIX-B1 R2): the
    // displayed id differing from the bound id proves nothing about
    // whether the send landed — the TTL + subset gate govern.
    assert.equal(h.api.loadOrderBatch()?.key, 'K1', 'record kept despite the flip');
    assert.ok(h.storedBatch(), 'record still stored');
  });

  it('R2 N-M1: a batch SURVIVES its bound check being gone and still resolves under its original key', async () => {
    // The round-1 check-absence drop fired in exactly the landed
    // case: the send landed (creating the newer displayed check, or
    // the bound check was paid and closed), the record was dropped,
    // and the intact cart went out under a fresh key — the kitchen
    // got the order twice. Standing law: the record drops ONLY on a
    // definitive outcome or TTL expiry, so even with the bound check
    // nowhere among the table's open checks, the record loads and
    // resolves under its ORIGINAL key; the multiset subset gate plus
    // the 2h TTL bound the cross-sitting exposure.
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: 'check-old', unknowns: 0 });
    h.api.setCheck({ id: 'check-new' }); // bound check 'check-old' is gone (paid/closed or displaced)
    assert.equal(h.api.loadOrderBatch()?.key, 'K1', 'record SURVIVES the bound-check-gone flip');
    assert.ok(h.storedBatch(), 'record still stored — not dropped on check grounds');
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(200, { check: { id: 'check-new' } }), reply(200, { check: { id: 'check-new' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2, 'resolve first, remainder second');
    assert.equal(h.calls[0].idempotency_key, 'K1', 'still resolves under the ORIGINAL key');
    assert.deepEqual(h.calls[0].items, [{ menu_item_id: 'A', quantity: 1 }]);
    assert.notEqual(h.calls[1].idempotency_key, 'K1', 'only the remainder goes out under a fresh key');
    assert.deepEqual(h.calls[1].items, [{ menu_item_id: 'B', quantity: 1 }], 'the landed items are not re-ordered');
    assert.equal(h.storedBatch(), null, 'no unresolved batch remains after it lands');
  });

  it('L3: an equal-signature re-send sends the batch\'s own items in its stored order', async () => {
    const h = makeGuestHarness();
    // Stored order is B,A (e.g. a legacy-migrated record); the live
    // cart was rebuilt A,B — same signature, different body order.
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'B', quantity: 1 }, { menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(200, { check: { id: 'c1' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 1, 'equal signature -> the send below IS the re-send');
    assert.equal(h.calls[0].idempotency_key, 'K1');
    assert.deepEqual(h.calls[0].items,
      [{ menu_item_id: 'B', quantity: 1 }, { menu_item_id: 'A', quantity: 1 }],
      'the canonical stored body goes out, not the reordered cartItems()');
  });

  it('a definitively refused batch is dropped and the full cart goes out fresh', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(400), reply(200, { check: { id: 'c9' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2, 'resolve refused, then the fresh send');
    assert.notEqual(h.calls[1].idempotency_key, 'K1', 'fresh key after a definitive refusal');
    assert.deepEqual(h.calls[1].items,
      [{ menu_item_id: 'A', quantity: 1 }, { menu_item_id: 'B', quantity: 1 }],
      'the full cart stands after a refusal — nothing was subtracted');
    assert.equal(h.api.getNotice()?.text, 'orderSent');
  });

  it('L4: a remainder that fails after a landed resolve gets the part-with-kitchen notice', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(200, { check: { id: 'c1' } }), reply(400)]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.api.getCart(), { B: 1 }, 'the landed items left the cart');
    assert.equal(h.api.getNotice()?.text, 'orderRestBlocked',
      'honest notice over the smaller cart, not the generic failure');
  });

  it('H2 (vm): ownPayment ignores a lastPayment whose order does not match the check', () => {
    const h = makeGuestHarness();
    h.api.setCheck({ square_order_id: 'ORD-Y' });
    h.api.setLastPayment({ order_id: 'ORD-X', payment_id: 'pay-other' });
    assert.equal(h.api.ownPaymentId(), undefined, 'another order\'s payment is never bound');
    h.api.setCheck({ square_order_id: 'ORD-X' });
    assert.equal(h.api.ownPaymentId(), 'pay-other', 'the matching own payment binds');
    h.api.setReceipt({ payment_id: 'pay-receipt' });
    assert.equal(h.api.ownPaymentId(), 'pay-receipt', 'the receipt wins when present');
  });

  it('R2 N-M2: the explicit server-confirmed clear drops the stuck record and frees the cart', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }, { menu_item_id: 'B', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1 }); // B deliberately removed -> the ask-your-server dead end
    h.scriptFetch([]); // no POST may happen before the clear
    await h.api.submitOrder();
    assert.equal(h.api.getNotice()?.act, 'clear-order-batch', 'the clear control is offered');
    assert.ok(h.storedBatch(), 'record still there — nothing clears it automatically');
    // The guest's server confirms the kitchen's state; the guest taps
    // the control. Only NOW may the record drop.
    h.api.clearOrderBatch();
    assert.equal(h.storedBatch(), null, 'the explicit tap drops the record');
    assert.equal(h.api.getNotice(), null, 'notice cleared');
    // And the current cart can be ordered fresh, under a fresh key.
    h.scriptFetch([reply(200, { check: { id: 'c7' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 1, 'the freed cart goes out');
    assert.notEqual(h.calls[0].idempotency_key, 'K1', 'fresh key after the clear — the stuck key is never reused');
    assert.deepEqual(h.calls[0].items, [{ menu_item_id: 'A', quantity: 1 }], 'only the current cart is sent');
    assert.equal(h.api.getNotice()?.text, 'orderSent');
  });

  it('R3 L1: the clear tap REFUSES when the guest has re-added the stored items', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }, { menu_item_id: 'B', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1 }); // B deliberately removed -> the ask-your-server dead end
    h.scriptFetch([]); // no POST may happen before or during the refused tap
    await h.api.submitOrder();
    assert.equal(h.api.getNotice()?.act, 'clear-order-batch', 'dead end reached — the clear control is offered');
    assert.ok(h.storedBatch(), 'record kept at the dead end');
    // The notice stays on screen while the guest keeps editing:
    // they re-add the stored items, so the cart is once more a
    // superset of the batch. Tapping clear NOW must refuse —
    // dropping the record would let a fresh Send order those items
    // anew, a duplicate if the batch had landed.
    h.api.setCart({ A: 1, B: 1 });
    h.api.clearOrderBatch();
    assert.equal(h.storedBatch()?.key, 'K1', 'tap refused — the record survives while its items are in the cart');
    assert.equal(h.api.getNotice()?.text, 'orderAskServer', 'the dead-end notice is re-rendered');
    assert.equal(h.api.getNotice()?.act, 'clear-order-batch', 'the clear control is still offered');
    assert.equal(h.calls.length, 0, 'no POST happened');
    // And no fresh send of those items follows: the next Send
    // resolves the stored batch under its ORIGINAL key (equal
    // signature -> the send below IS its re-send).
    h.scriptFetch([reply(200, { check: { id: 'c8' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 1, 'one send only');
    assert.equal(h.calls[0].idempotency_key, 'K1', 'the stored batch goes out under its original key, never a fresh one');
    assert.equal(h.storedBatch(), null, 'record consumed by the landed re-send');
  });

  it('R2 L1: a remainder that fails non-definitively (5xx) gets the "may have been sent" notice', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(200, { check: { id: 'c1' } }), reply(503)]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.api.getCart(), { B: 1 }, 'the landed items left the cart');
    assert.equal(h.api.getNotice()?.text, 'orderRestUnknown',
      'a 5xx remainder may have landed — never "could not be sent"');
    assert.ok(h.storedBatch(), 'the remainder record is kept — its outcome is unknown');
  });

  it('R2 L1: a remainder lost to a transport failure also gets the "may have been sent" notice', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(200, { check: { id: 'c1' } }), reply(0)]); // reply(0) = scripted network throw
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2);
    assert.equal(h.api.getNotice()?.text, 'orderRestUnknown',
      'a timeout remainder may have landed — ask the server, do not claim it failed');
    assert.ok(h.storedBatch(), 'the remainder record is kept');
  });

  it('R2 L2: legacy records migrate flagged, and a 400 on their resolve is UNKNOWN, not a refusal', async () => {
    const h = makeGuestHarness();
    h.seedLegacy({ key: 'K9', sig: 'Ax1', ts: Date.now() });
    const rec = h.api.loadOrderBatch();
    assert.equal(rec?.key, 'K9', 'legacy record migrated');
    assert.equal(rec?.migrated, true, 'migration flags the record (FIX-B1 R2 L2)');
    // (JSON round-trip: the migrated record lives in the vm realm.)
    assert.deepEqual(JSON.parse(JSON.stringify(rec?.items)), [{ menu_item_id: 'A', quantity: 1 }], 'items rebuilt from the signature');
    h.api.setCart({ A: 1, B: 1 });
    // The re-send draws a 400 (cart_hash mismatch against the
    // original pre-fix body order) — for a migrated record that does
    // NOT prove the batch never landed.
    h.scriptFetch([reply(400)]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 1, 'nothing else is sent while the migrated batch is unresolved');
    assert.deepEqual(h.api.getCart(), { A: 1, B: 1 }, 'cart untouched');
    assert.ok(h.storedBatch(), 'record kept — a migrated 400 is an unknown outcome');
    assert.equal(h.storedBatch()?.unknowns, 1, 'the unknown outcome is counted on the record');
  });

  it('R2 L2: a NON-migrated record still treats a resolve 400 as a definitive refusal', async () => {
    const h = makeGuestHarness();
    h.seedBatch({ key: 'K1', items: [{ menu_item_id: 'A', quantity: 1 }], ts: Date.now(), checkId: null, unknowns: 0 });
    h.api.setCart({ A: 1, B: 1 });
    h.scriptFetch([reply(400), reply(200, { check: { id: 'c9' } })]);
    await h.api.submitOrder();
    assert.equal(h.calls.length, 2, 'refusal, then the full cart goes out fresh');
    assert.notEqual(h.calls[1].idempotency_key, 'K1', 'fresh key after a definitive refusal');
  });
});

// ---------------------------------------------------------- FIX-B1 R2 --
// Source pins for the round-3 fixes that the vm harness cannot see
// (the notice renderer and the click delegation live outside the
// order slice), plus the standing-law pins for N-M1.
describe('FIX-B1 R2 — round-3 source pins', () => {
  it('N-M1: the TTL is 2h and no check-absence drop state remains', () => {
    assert.ok(guestSrc.includes('const ORDER_KEY_TTL_MS = 2 * 60 * 60 * 1000'), 'TTL cut to 2h');
    assert.ok(!guestSrc.includes('openCheckIds'), 'open-checks drop state removed entirely');
  });

  it('N-M2: the notice renders the clear control only for the ask-server act, and the click case is wired', () => {
    const nh = guestSrc.slice(
      guestSrc.indexOf('function noticeHtml()'),
      guestSrc.indexOf('function syncFooterPadding()'),
    );
    assert.ok(nh.includes("notice.act === 'clear-order-batch'"), 'button gated on the notice act');
    assert.ok(nh.includes('data-action="clear-order-batch"'), 'button carries the clear action');
    assert.ok(nh.includes("t('orderClearBatch')"), 'button label is the new i18n key');
    assert.ok(guestSrc.includes("case 'clear-order-batch': clearOrderBatch();"), 'click delegation handles the clear');
    assert.equal(guestSrc.split('orderClearBatch:').length - 1, 5, 'orderClearBatch exists in all five guest languages');
    assert.equal(guestSrc.split('orderRestUnknown:').length - 1, 5, 'orderRestUnknown exists in all five guest languages');
  });

  it('L2: migration flags the record and definitiveness is judged per batch', () => {
    assert.ok(guestSrc.includes('migrated: true'), 'legacy migration sets the flag');
    assert.ok(guestSrc.includes('function isDefinitiveForBatch(status, batch)'), 'per-batch definitiveness helper exists');
    assert.ok(guestSrc.includes('isDefinitiveForBatch(out.res.status, batch)'), 'the resolver uses it');
    assert.ok(guestSrc.includes('isDefinitiveForBatch(res.status, batch)'), 'the main send uses it');
  });
});

// ---------------------------------------------------------- FIX-B1 R2 L3 --
// Behavioural coverage for the FPA-18 H1 wallet rebuild. The wallet
// section of the shipped public/t/app.js (walletState through
// walletTokenize) is evaluated VERBATIM in a node:vm context over a
// minimally stubbed Square/payments surface, and the scenario drives
// the real setupWallets()/buildWallets() through it: a second total
// change must rebuild the sheet with the NEW total. The pre-fix code
// (debounce timer re-entering setupWallets) would loop in the
// debounce branch forever and fail this test.
const walletSlice = guestSrc.slice(
  guestSrc.indexOf('let walletState = {'),
  guestSrc.indexOf('// Clover: card details go DIRECTLY'),
);

function makeWalletHarness() {
  const sandbox: Record<string, unknown> = { console, setTimeout, clearTimeout };
  const ctx = vm.createContext(sandbox);
  const prelude = [
    "let check = { square_order_id: 'ORD-W', currency: 'CAD', remaining_cents: 1000 };",
    'let receipt = null;',
    'let fakePayCents = 1000;',
    'const currentAttempt = () => null;',
    'const payCents = () => fakePayCents;',
    'const tipCentsFor = () => 0;',
    'const elements = {};',
    "const $ = (id) => elements[id] || (elements[id] = { style: {}, innerHTML: '' });",
    'const paymentRequests = [];',
    'const fakePayments = {',
    '  paymentRequest: (opts) => { paymentRequests.push(opts); return {}; },',
    '  applePay: async () => ({ attach: async () => {}, destroy: async () => {} }),',
    '  googlePay: async () => ({ attach: async () => {}, destroy: async () => {} }),',
    '};',
    "const getCardConfig = async () => ({ provider: 'square' });",
    'const getSquarePayments = async () => fakePayments;',
    'const syncFooterPadding = () => {};',
    'const t = (key) => key;',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__wapi = {',
    '  setupWallets, buildWallets,',
    '  state() { return walletState; },',
    '  requests() { return paymentRequests; },',
    '  setTotal(cents) { fakePayCents = cents; check.remaining_cents = cents; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + walletSlice + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox as any).__wapi;
}

describe('FPA-18 H1 — wallet rebuild (vm, real setupWallets/buildWallets)', () => {
  it('L3: a second total change rebuilds the sheet with the NEW total', async () => {
    const w = makeWalletHarness();
    await w.setupWallets(); // the first build is immediate
    assert.equal(w.requests().length, 1, 'first build ran');
    assert.equal(w.requests()[0].total.amount, '10.00', 'first sheet carries the first total');
    const firstKey = w.state().key;
    assert.ok(firstKey, 'built key recorded');

    w.setTotal(1250); // the guest changes the tip/amount
    await w.setupWallets(); // debounce branch: arms the 600ms timer, no immediate rebuild
    assert.equal(w.requests().length, 1, 'rebuild is debounced, not immediate');
    await new Promise((r) => setTimeout(r, 900)); // let the debounce timer fire and the build settle

    assert.equal(w.requests().length, 2,
      'the debounce timer rebuilt the sheet (pre-fix it re-entered the debounce and looped forever)');
    assert.equal(w.requests()[1].total.amount, '12.50', 'the rebuilt sheet carries the NEW total');
    assert.notEqual(w.state().key, firstKey, 'the built key advanced');
    assert.ok(w.state().key.includes('1250'), 'the built key matches the new total');
  });
});
