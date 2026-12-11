// Smart Table Fix Batch 2 — worker W7 (guest frontend), tests/fb2-guest.test.ts
//
// Behavioural vm-harness tests (style of tests/fpa-highs.test.ts: slice
// the shipped public/t/app.js source, stub the DOM/network surface, drive
// the real functions) for the four FB2 guest findings:
//
//   FPA-05 M1  multi-check: the bill API returns ALL open checks; the
//              guest can view and pay EACH one (switcher), default newest.
//   FPA-18 M1  cart additions DURING an order send survive its success;
//              the menu steppers are disabled while `ordering`.
//   FPA-18 M2  as CORRECTED by the FB2 review round (A-H1): a stored
//              attempt is by construction blocked or unconfirmed, so a
//              CHANGED balance must NOT discard its idempotency key —
//              the retry runs the same-key re-check first (server
//              replays a landed payment; a definitive not-paid clears
//              the attempt and only then does the guest re-quote).
//              Unchanged balance: retry as before.
//   A-H2       a 'paid' claim row never enters the client selection.
//   A-M4       the check switcher is inert (and renders disabled) while
//              paying || ordering.
//   A-M3       wallet tokenize is NOT on the 30s bound (the native
//              sheet waits on the user); card tokenize keeps it.
//   R2-L1      wallet tokenize still carries a generous 4-minute
//              wedge-recovery bound: a sheet promise that never
//              settles must not strand `paying` until a reload.
//   R2-L2      a genuinely HUNG Square card()/attach() is dropped
//              after the second consecutive caller timeout and rebuilt.
//   A6-L1      the drop is an ELAPSED-time deadline (2x the caller
//              bound since the build started), not a count of caller
//              timeouts: two CONCURRENT waiters timing out together
//              cannot burn the build's whole budget (A-R5 L1).
//   A6-L2      the two R3-M1 paths round 4 shipped without tests: a
//              caller whose wait overlaps the drop receives the build's
//              null and falls through to the live build, and a
//              payments-instance swap supersedes an in-flight build
//              (A-R5 L2).
//   A7-L2      the deadline is 1.9x the caller bound on a MONOTONIC
//              clock (performance.now()), not exactly 2x on the wall
//              clock: sequential callers used to reach the drop at an
//              age of exactly 2x the bound — zero margin against a
//              timer reading 1ms short, and a wall-clock jump could
//              strand or early-drop a build (A-R6 L2). The R2-L2 /
//              A6-L1 / A6-L2 tests above pin the new threshold
//              unmodified: their builds land or hang at ages the 1.9x
//              deadline treats identically to 2x.
//   R2-H1/L3   paid items render settled (disabled + ALREADY PAID)
//              wherever the bill puts them — including shifted to a
//              new index, matched client-side by fingerprint+ordinal;
//              one of two identical lines paid leaves the twin tappable.
//   R2-I1      adoptOrderedCheck's selection bookkeeping survives a
//              throw in the claims rebuild.
//   FPA-18 M3  hanging payment SDK calls time out (loadScript 15s,
//              tokenize/attach 30s via withTimeout) and `paying` clears.
//
// NOTE (i18n): FB2 adds TWO keys per guest language — billLabel and
// payTimedOut (en/fa/zh/hi/pa) — so the i18n parity pin in
// tests/v0811-f8-hardening.test.ts moves 138 -> 140 at integration.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-guest.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const guestSrc = await readFile(new URL('../public/t/app.js', import.meta.url), 'utf8');
// Test-only shrink of the two FB2 timeout constants so the hanging-call
// scenarios settle in milliseconds. The shipped values stay 15000/30000;
// only the constant's VALUE is substituted, the logic is verbatim.
const guestSrcFast = guestSrc
  .replace('const SCRIPT_LOAD_TIMEOUT_MS = 15000;', 'const SCRIPT_LOAD_TIMEOUT_MS = 60;')
  .replace('const TOKENIZE_TIMEOUT_MS = 30000;', 'const TOKENIZE_TIMEOUT_MS = 60;')
  // R2-L1: the wallet safety bound shrinks to 200ms — still beyond the
  // 150ms slow-sheet authorization in the A-M3 test, so that test keeps
  // proving the sheet is not on the 30s (60ms here) card bound.
  .replace('const WALLET_TOKENIZE_TIMEOUT_MS = 240000;', 'const WALLET_TOKENIZE_TIMEOUT_MS = 200;');
assert.notEqual(guestSrcFast, guestSrc, 'timeout constants found for the fast variant');
assert.ok(guestSrc.includes('const SCRIPT_LOAD_TIMEOUT_MS = 15000;'), 'shipped loadScript timeout is 15s');
assert.ok(guestSrc.includes('const TOKENIZE_TIMEOUT_MS = 30000;'), 'shipped tokenize/attach timeout is 30s');
assert.ok(guestSrc.includes('const WALLET_TOKENIZE_TIMEOUT_MS = 240000;'), 'shipped wallet safety bound is 4 minutes');

type FetchReply = { ok: boolean; status: number; json: () => Promise<unknown> };
const reply = (status: number, data: unknown = {}): FetchReply => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => data,
});

function makeStorage() {
  const store = new Map<string, string>();
  return {
    store,
    storage: {
      getItem: (k: string) => (store.has(k) ? (store.get(k) as string) : null),
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); },
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() { return store.size; },
    },
  };
}

// ------------------------------------------------------------ FPA-05 M1 --
// Harness over the multi-check helpers + fetchBill (and fetchTimeout).
const fetchTimeoutSrc = guestSrc.slice(
  guestSrc.indexOf('async function fetchTimeout'),
  guestSrc.indexOf('async function getCardConfig'),
);
const billSlice = guestSrc.slice(
  guestSrc.indexOf('const checkKeyOf'),
  guestSrc.indexOf('// ---- Review capture'),
);

const CHECK_1 = {
  id: 'chk-1', square_order_id: 'ORD-1', state: 'OPEN', total_cents: 3000, remaining_cents: 3000,
  currency: 'CAD', items: [{ name: 'Soup', quantity: 1, amount_cents: 3000 }], tenders: [], item_claims: [],
};
const CHECK_2 = {
  id: 'chk-2', square_order_id: 'ORD-2', state: 'OPEN', total_cents: 5000, remaining_cents: 5000,
  currency: 'CAD', items: [{ name: 'Steak', quantity: 1, amount_cents: 5000 }], tenders: [], item_claims: [],
};

function makeBillHarness() {
  const sandbox: Record<string, unknown> = { console, setTimeout, clearTimeout, AbortController: globalThis.AbortController };
  const ctx = vm.createContext(sandbox);
  const prelude = [
    'let table = null;',
    'let check = null;',
    'let allChecks = [];',
    'let selectedCheckId = null;',
    'let receipt = null;',
    'let paying = false;',
    'let ordering = false;',
    'let loadFailed = false;',
    'let posUnavailable = false;',
    'let claimsByIdx = {};',
    'let items = {};',
    'let customCents = 0;',
    'let orderingEnabled = false;',
    'let reviewUrl = null;',
    'let loyaltyEnabled = false;',
    'let printEnabled = true;',
    "const deviceId = 'dev-1';",
    "const tableToken = 'tok-vm';",
    'const itemFp = (it) => it.name + "|" + it.quantity + "|" + it.amount_cents;',
    'const claimAt = (idx) => { const c = claimsByIdx[idx]; if (!c || !check || !check.items[idx]) return null; return c.item_fingerprint === itemFp(check.items[idx]) ? c : null; };',
    "const t = (key, vars) => key === 'billLabel' ? 'Bill ' + (vars && vars.n) : key;",
    'const formatMoney = (cents, cur) => "$" + (cents / 100).toFixed(2);',
    'const esc = (s) => String(s ?? "");',
    'const render = () => {};',
    'const setNotice = () => {};',
    'let reconcileCalls = 0;',
    'const reconcileAttempt = () => { reconcileCalls++; };',
    'let fetchHandler = async () => { throw new Error("no fetch handler"); };',
    'const fetch = (url, opts) => fetchHandler(url, opts);',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = {',
    '  fetchBill, selectCheckByKey, renderCheckSwitcher, applyCheckClaims,',
    '  setFetch(fn) { fetchHandler = fn; },',
    '  setBusy(p, o) { paying = p; ordering = o; },',
    '  getCheck() { return check; }, getAll() { return allChecks; }, getSelected() { return selectedCheckId; },',
    '  getItems() { return items; }, getClaims() { return claimsByIdx; },',
    '  getReconcileCalls() { return reconcileCalls; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + fetchTimeoutSrc + '\n' + billSlice + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (sandbox as any).__api;
  const payload = (checks: unknown[], newest: unknown) => async () =>
    reply(200, { table: { id: 'tbl', name: '4', state: 'PAYING' }, check: newest, checks, ordering_enabled: false, loyalty_enabled: false, google_review_url: null, capabilities: { print: true } });
  return { api, payload };
}

describe('FB2 FPA-05 M1 — every open check is rendered and payable', () => {
  it('defaults to the newest check and renders a switcher with both bills and totals', async () => {
    const { api, payload } = makeBillHarness();
    api.setFetch(payload([CHECK_1, CHECK_2], CHECK_2));
    await api.fetchBill();
    assert.equal(api.getCheck().square_order_id, 'ORD-2', 'default = newest (pre-FB2 behaviour)');
    assert.equal(api.getAll().length, 2, 'both open checks are kept');
    const html = api.renderCheckSwitcher();
    assert.ok(html.includes('Bill 1') && html.includes('Bill 2'), 'switcher labels both bills by recency');
    assert.ok(html.includes('$30.00') && html.includes('$50.00'), 'switcher shows each bill total');
    assert.ok(html.includes('data-v="chk-2"') && html.includes('data-v="chk-1"'), 'each tab targets its check');
  });

  it('selecting Bill 1 makes it THE check (pay/order act on it) and the poll preserves the selection', async () => {
    const { api, payload } = makeBillHarness();
    api.setFetch(payload([CHECK_1, CHECK_2], CHECK_2));
    await api.fetchBill();
    // The ACTIVE tab is the selected (newest) check — asserted on the
    // real rendered class, not a pattern that matches anything.
    let html = api.renderCheckSwitcher();
    assert.ok(html.includes('class="split-tab active" data-action="check" data-v="chk-2"'),
      'before selection the newest check tab is the active one');
    assert.ok(html.includes('class="split-tab " data-action="check" data-v="chk-1"'),
      'the other tab renders without the active class');
    assert.equal(api.selectCheckByKey('chk-1'), true);
    assert.equal(api.getCheck().square_order_id, 'ORD-1', 'the displayed/payable check switched');
    assert.equal(api.getCheck().remaining_cents, 3000, 'its own balance is what a payment would act on');
    await api.fetchBill(); // a poll must not yank the guest back to the newest check
    assert.equal(api.getCheck().square_order_id, 'ORD-1', 'selection preserved across polls while open');
    html = api.renderCheckSwitcher();
    assert.ok(html.includes('class="split-tab active" data-action="check" data-v="chk-1"'),
      'after selection Bill 1 carries the active class');
    assert.ok(!html.includes('class="split-tab active" data-action="check" data-v="chk-2"'),
      'and Bill 2 no longer does');
  });

  it('A-M4: the switcher is inert and renders disabled while paying or ordering', async () => {
    const { api, payload } = makeBillHarness();
    api.setFetch(payload([CHECK_1, CHECK_2], CHECK_2));
    await api.fetchBill();
    api.setBusy(true, false); // paying
    assert.equal(api.selectCheckByKey('chk-1'), false, 'click ignored while paying');
    assert.equal(api.getCheck().square_order_id, 'ORD-2', 'the in-flight payment keeps its check');
    assert.ok(api.renderCheckSwitcher().includes('data-v="chk-1" disabled'),
      'tabs render disabled while paying');
    api.setBusy(false, true); // ordering
    assert.equal(api.selectCheckByKey('chk-1'), false, 'click ignored while ordering');
    assert.ok(api.renderCheckSwitcher().includes('data-v="chk-2" disabled'),
      'tabs render disabled while ordering');
    api.setBusy(false, false);
    assert.equal(api.selectCheckByKey('chk-1'), true, 'switcher works again once idle');
    assert.ok(!api.renderCheckSwitcher().includes('disabled'), 'no disabled tabs when idle');
  });

  it('A-H2 (client): a poll carrying MY paid claim row never selects the paid item', async () => {
    const { api, payload } = makeBillHarness();
    const paidCheck = {
      ...CHECK_1,
      item_claims: [
        { item_index: 0, item_fingerprint: 'Soup|1|3000', mine: true, status: 'paid', claimed_at: '2026-12-09T00:00:00Z' },
      ],
    };
    api.setFetch(payload([paidCheck], paidCheck));
    await api.fetchBill();
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), {},
      'the paid item stays OUT of the selection (payCents cannot charge it twice)');
    assert.equal(api.getClaims()[0]?.status, 'paid', 'the claim mirror still records it as settled');
  });

  it('a selection that is no longer open falls back to the newest check', async () => {
    const { api, payload } = makeBillHarness();
    api.setFetch(payload([CHECK_1, CHECK_2], CHECK_2));
    await api.fetchBill();
    api.selectCheckByKey('chk-1');
    api.setFetch(payload([CHECK_2], CHECK_2)); // chk-1 got paid/closed elsewhere
    await api.fetchBill();
    assert.equal(api.getCheck().square_order_id, 'ORD-2', 'falls back to the newest remaining check');
    assert.equal(api.renderCheckSwitcher(), '', 'no switcher with a single open check');
  });

  it('source pins: fetchBill reads data.checks, the bill render includes the switcher, clicks are wired', () => {
    assert.ok(guestSrc.includes('Array.isArray(data.checks)'), 'fetchBill consumes data.checks');
    assert.ok(guestSrc.includes('${renderCheckSwitcher()}'), 'bill render includes the switcher');
    assert.ok(guestSrc.includes("case 'check': selectCheckByKey(el.dataset.v);"), 'click delegation selects the check');
    assert.equal(guestSrc.split('billLabel:').length - 1, 5, 'billLabel exists in all five guest languages');
  });
});

// ------------------------------------------------------------ FPA-18 M1 --
// Harness over the Batch-1 order slice (same boundaries as fpa-highs).
const orderSlice = guestSrc.slice(
  guestSrc.indexOf('const ORDER_KEY_TTL_MS'),
  guestSrc.indexOf('function renderMenu()'),
);
// A-L1: adoptOrderedCheck (inside the order slice) calls applyCheckClaims,
// which lives in the bill section of the file — inject the REAL function.
const applyClaimsSrc = guestSrc.slice(
  guestSrc.indexOf('function applyCheckClaims'),
  guestSrc.indexOf('function selectCheckByKey'),
);

function makeOrderHarness() {
  const { storage } = makeStorage();
  const sandbox: Record<string, unknown> = { localStorage: storage, sessionStorage: storage, console };
  const ctx = vm.createContext(sandbox);
  const prelude = [
    'let cart = {};',
    'let check = null;',
    'let allChecks = [];',
    'let selectedCheckId = null;',
    'let ordering = false;',
    'let menuLoaded = true;',
    'let claimsByIdx = {};',
    'let items = {};',
    "let view = 'menu';",
    'let lastNotice = null;',
    "const tableToken = 'tok-vm';",
    'const itemFp = (it) => it.name + "|" + it.quantity + "|" + it.amount_cents;',
    'const claimAt = (idx) => { const c = claimsByIdx[idx]; if (!c || !check || !check.items[idx]) return null; return c.item_fingerprint === itemFp(check.items[idx]) ? c : null; };',
    'const setNotice = (text, kind, act) => { lastNotice = text ? { text, kind: kind || "err", act: act || null } : null; };',
    'const render = () => {};',
    'const t = (key) => key;',
    'const cartCount = () => Object.values(cart).reduce((a, b) => a + b, 0);',
    'let uuidCounter = 0;',
    "const uuid = () => '00000000-0000-4000-8000-' + String(++uuidCounter).padStart(12, '0');",
    'let fetchHandler = async () => { throw new Error("no fetch handler set"); };',
    'const fetchTimeout = (url, opts) => fetchHandler(url, opts);',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = {',
    '  submitOrder, adoptOrderedCheck,',
    '  setCart(c) { cart = c; }, getCart() { return cart; },',
    '  getCheck() { return check; }, getSelected() { return selectedCheckId; },',
    '  getAll() { return allChecks; },',
    '  getClaims() { return claimsByIdx; }, getItems() { return items; },',
    '  setFetch(fn) { fetchHandler = fn; }, getNotice() { return lastNotice; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + applyClaimsSrc + '\n' + orderSlice + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox as any).__api;
}

describe('FB2 FPA-18 M1 — in-flight cart additions survive a successful send', () => {
  it('only the sent quantities are subtracted; an item added mid-send stays in the cart', async () => {
    const api = makeOrderHarness();
    api.setCart({ A: 1, B: 2 });
    const calls: unknown[] = [];
    api.setFetch(async (_url: string, opts: { body: string }) => {
      calls.push(JSON.parse(opts.body));
      // The guest adds an item WHILE the send is in flight (e.g. a
      // second tap path / programmatic add the disabled steppers
      // cannot be blamed for) — it must not be silently dropped.
      api.setCart({ ...api.getCart(), C: 1 });
      return reply(200, { check: { id: 'chk-9', square_order_id: 'ORD-9' } });
    });
    await api.submitOrder();
    assert.equal(calls.length, 1, 'one order sent');
    assert.deepEqual(JSON.parse(JSON.stringify(api.getCart())), { C: 1 },
      'sent A/B are gone, the mid-send addition C survives');
    assert.equal(api.getNotice()?.text, 'orderSent');
    assert.equal(api.getSelected(), 'chk-9', 'the landed order check becomes the selected/displayed check');
  });

  it('a plain successful send still empties the sent cart (Batch-1 behaviour intact)', async () => {
    const api = makeOrderHarness();
    api.setCart({ A: 2 });
    api.setFetch(async () => reply(200, { check: { id: 'chk-9', square_order_id: 'ORD-9' } }));
    await api.submitOrder();
    assert.deepEqual(JSON.parse(JSON.stringify(api.getCart())), {}, 'cart empty after a fully sent order');
  });

  it('A-L1: a landed order adopts its check WITH that check\u2019s claims applied at once', async () => {
    const api = makeOrderHarness();
    api.setCart({ A: 1 });
    const landedCheck = {
      id: 'chk-9', square_order_id: 'ORD-9',
      items: [{ name: 'Soup', quantity: 1, amount_cents: 3000 }],
      item_claims: [
        { item_index: 0, item_fingerprint: 'Soup|1|3000', mine: true, status: 'claimed', claimed_at: '2026-12-09T00:00:00Z' },
      ],
    };
    api.setFetch(async () => reply(200, { check: landedCheck }));
    await api.submitOrder();
    assert.equal(api.getSelected(), 'chk-9');
    assert.equal(api.getClaims()[0]?.item_fingerprint, 'Soup|1|3000',
      'claimsByIdx reflects the ADOPTED check immediately, not at the next poll');
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), { 0: true },
      'the selection mirror is rebuilt for the adopted check too');
  });

  it('R2-I1: adoptOrderedCheck keeps its selection bookkeeping even when the claims rebuild throws', () => {
    const api = makeOrderHarness();
    // An item whose name explodes on string conversion makes the REAL
    // applyCheckClaims throw (via claimAt -> itemFp) — the exact shape
    // R2-I1 guards: one shared try used to skip selectedCheckId and
    // allChecks along with the claims mirror, so the next poll
    // reverted the display to the previously selected check.
    const evilName = {
      toString() { throw new Error('boom'); },
      valueOf() { throw new Error('boom'); },
    };
    const landed = {
      id: 'chk-9', square_order_id: 'ORD-9',
      items: [{ name: evilName, quantity: 1, amount_cents: 100 }],
      item_claims: [
        { item_index: 0, item_fingerprint: 'x|1|100', mine: true, status: 'claimed', claimed_at: '2026-12-09T00:00:00Z' },
      ],
    };
    api.adoptOrderedCheck(landed);
    assert.equal(api.getSelected(), 'chk-9',
      'selectedCheckId is set even though applyCheckClaims threw');
    assert.equal(api.getCheck()?.id, 'chk-9', 'the adopted check is the displayed check');
    assert.equal(api.getAll().length, 1, 'allChecks learned about the adopted check');
    assert.equal(api.getAll()[0]?.id, 'chk-9');
  });

  it('A-L3: the menu steppers render disabled while ordering, enabled when idle (behavioural)', () => {
    const menuSrc = guestSrc.slice(
      guestSrc.indexOf('function renderMenu()'),
      guestSrc.indexOf('function renderViewTabs()'),
    );
    const sandbox: Record<string, unknown> = { console };
    const ctx = vm.createContext(sandbox);
    const prelude = [
      'let menuLoaded = true;',
      'let menuItems = [{ id: "A", name: "Soup", description: "", priceCents: 3000, currency: "CAD" }];',
      'let cart = { A: 1 };',
      'let ordering = false;',
      'const esc = (s) => String(s ?? "");',
      'const t = (key) => key;',
      'const formatMoney = (cents) => "$" + (cents / 100).toFixed(2);',
      'const cartTotal = () => 3000;',
      'const cartCount = () => 1;',
      'const noticeHtml = () => "";',
      'const menuCurrency = () => "CAD";',
      '',
    ].join('\n');
    const driver = [
      'globalThis.__api = {',
      '  renderMenu,',
      '  setOrdering(v) { ordering = v; },',
      '};',
      '',
    ].join('\n');
    vm.runInContext(prelude + menuSrc + '\n' + driver, ctx);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mApi = (sandbox as any).__api;
    const idle = mApi.renderMenu();
    assert.ok(!idle.includes('disabled'), 'idle: no disabled controls');
    mApi.setOrdering(true);
    const busy = mApi.renderMenu();
    assert.equal(busy.split('disabled').length - 1, 3,
      'ordering: BOTH steppers and the Send button render disabled');
    assert.ok(busy.includes('data-action="order" disabled'), 'the Send button itself is disabled');
  });

  it('source pins: steppers disable while ordering and submitOrder no longer wipes the cart', () => {
    const menu = guestSrc.slice(guestSrc.indexOf('function renderMenu()'), guestSrc.indexOf('function renderViewTabs()'));
    assert.equal(menu.split("${ordering ? 'disabled' : ''}").length - 1, 3, 'both stepper buttons disable while ordering (the third is the pre-existing Send button disable)');
    const submit = guestSrc.slice(guestSrc.indexOf('async function submitOrder()'), guestSrc.indexOf('function renderMenu()'));
    assert.ok(submit.includes('subtractFromCart(sentItems)'), 'success subtracts only the sent snapshot');
    assert.ok(!submit.includes('cart = {};'), 'the cart-wiping success path is gone');
    assert.ok(guestSrc.includes('if (ordering) break;'), 'cart clicks are also guarded while ordering');
  });
});

// ------------------------------------------------- FPA-18 M2 + M3 (pay) --
// Harness over attempts -> processPayment (includes Square/wallets/order).
const paySliceSrc = (src: string) => src.slice(
  src.indexOf('const memAttempts'),
  src.indexOf('// ---- render', src.indexOf('const memAttempts')),
);

function makePayHarness(src: string, opts: { neverLoadScript?: boolean } = {}) {
  const { storage } = makeStorage();
  const scriptEl: Record<string, unknown> = { remove() { /* noop */ } };
  const sandbox: Record<string, unknown> = {
    console, setTimeout, clearTimeout,
    localStorage: storage, sessionStorage: storage,
    crypto: globalThis.crypto,
    // FB2-A round 7 (A-R6 L2): the build-age clock in app.js is
    // performance.now() now; a bare vm context has no `performance`
    // global, so the harness supplies the host one (in the browser
    // it is native). No other harness global changed.
    performance: globalThis.performance,
    AbortController: globalThis.AbortController,
    document: {
      createElement: () => scriptEl,
      head: {
        appendChild: (s: Record<string, unknown>) => {
          if (!opts.neverLoadScript && typeof s.onload === 'function') {
            queueMicrotask(() => (s.onload as () => void)());
          }
        },
      },
    },
  };
  sandbox.window = sandbox;
  const ctx = vm.createContext(sandbox);
  const prelude = [
    'let table = null;',
    'let check = null;',
    'let allChecks = [];',
    'let selectedCheckId = null;',
    'let receipt = null;',
    'let lastPayment = null;',
    'let receiptChoice = null;',
    'let receiptPrintState = null;',
    'let receiptEmailDone = false;',
    "let receiptEmailDraft = '';",
    'let paying = false;',
    'let loadFailed = false;',
    'let posUnavailable = false;',
    'let claimsByIdx = {};',
    "let mode = 'full', people = 2, customCents = 0, items = {}, tipPct = 15;",
    'let lastNotice = null;',
    "const deviceId = 'dev-1';",
    "const tableToken = 'tok-vm';",
    'const itemFp = (it) => it.name + "|" + it.quantity + "|" + it.amount_cents;',
    'const claimAt = () => null;',
    'const t = (key) => key;',
    'const formatMoney = (cents) => "$" + (cents / 100).toFixed(2);',
    'const esc = (s) => String(s ?? "");',
    'const render = () => {};',
    'const setNotice = (text, kind, act) => { lastNotice = text ? { text, kind: kind || "err", act: act || null } : null; };',
    'const $ = () => ({ style: {}, innerHTML: "" });',
    'let fetchHandler = async () => { throw new Error("no fetch handler set"); };',
    'const fetch = (url, opts) => fetchHandler(url, opts);',
    'let uuidCounter = 0;',
    "const uuid = () => '00000000-0000-4000-8000-' + String(++uuidCounter).padStart(12, '0');",
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = {',
    '  processPayment, loadAttempt, saveAttempt, clearAttempt, payCents, loadScript, squareTokenize,',
    '  ensureSquareCard, walletTokenize,',
    '  setCheck(c) { check = c; }, getCheck() { return check; },',
    '  setFetch(fn) { fetchHandler = fn; },',
    '  setSquare(s) { globalThis.Square = s; },',
    '  setWallet(kind, w) { if (kind === "apple") walletState.apple = w; else walletState.google = w; },',
    '  getPaying() { return paying; }, getNotice() { return lastNotice; }, getReceipt() { return receipt; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + paySliceSrc(src) + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox as any).__api as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const PAY_CHECK = {
  id: 'chk-1', square_order_id: 'ORD-1', state: 'OPEN', total_cents: 5000, remaining_cents: 2000,
  currency: 'CAD', items: [{ name: 'Steak', quantity: 1, amount_cents: 5000 }], tenders: [], item_claims: [],
};
const billReply = (check: unknown) => reply(200, {
  table: { id: 'tbl', name: '4', state: 'PAYING' }, check, checks: [check],
  ordering_enabled: false, loyalty_enabled: false, google_review_url: null, capabilities: { print: true },
});

describe('FB2 FPA-18 M2 (corrected, A-H1) — a changed balance never discards an unconfirmed key', () => {
  it('blocked:true + changed balance: the retry re-checks under the SAME key and keeps it while unknown', async () => {
    const api = makePayHarness(guestSrc);
    api.setCheck({ ...PAY_CHECK, remaining_cents: 1500 }); // bill moved: 2000 -> 1500
    api.saveAttempt({ orderId: 'ORD-1', key: 'K-FROZEN', mode: 'full', amount: 2000, tip: 300, remainingBefore: 2000, blocked: true, ts: Date.now() });
    const bodies: Record<string, unknown>[] = [];
    api.setFetch(async (url: string, opts?: { body: string }) => {
      if (String(url).includes('/pay')) {
        bodies.push(JSON.parse(opts?.body || '{}'));
        // The server still cannot confirm the original attempt.
        return reply(409, { code: 'payment_state_unknown' });
      }
      return billReply(api.getCheck());
    });
    await api.processPayment(async () => 'nonce-recheck', 'card');
    assert.equal(bodies.length, 1, 'the same-key re-check WAS posted (not blocked by the balance change)');
    assert.equal(bodies[0].idempotency_key, 'K-FROZEN', 'under the original key');
    assert.equal(bodies[0].amount_cents, 2000, 'the frozen amount is what gets re-checked');
    const kept = api.loadAttempt('ORD-1');
    assert.ok(kept && kept.key === 'K-FROZEN' && kept.blocked === true,
      'the attempt and its key SURVIVE a changed balance while the outcome is unknown');
    assert.equal(api.getPaying(), false, 'paying is not left set');
  });

  it('changed balance BECAUSE the payment landed: the re-check replays it and the guest gets their success', async () => {
    const api = makePayHarness(guestSrc);
    // The guest's 1200 attempt landed; someone can see remaining dropped
    // 2000 -> 800 by exactly that payment. The stored attempt is
    // unconfirmed on this phone (its response was lost).
    api.setCheck({ ...PAY_CHECK, remaining_cents: 800 });
    api.saveAttempt({ orderId: 'ORD-1', key: 'K-LANDED', mode: 'full', amount: 1200, tip: 180, remainingBefore: 2000, blocked: false, ts: Date.now() });
    const bodies: Record<string, unknown>[] = [];
    api.setFetch(async (url: string, opts?: { body: string }) => {
      if (String(url).includes('/pay')) {
        bodies.push(JSON.parse(opts?.body || '{}'));
        // Server replays the finished key: the stored result comes back.
        return reply(200, { paymentId: 'pay-landed', checkState: 'OPEN', remainingCents: 800 });
      }
      return billReply(api.getCheck());
    });
    await api.processPayment(async () => 'nonce-recheck', 'card');
    assert.equal(bodies.length, 1, 'the re-check was posted');
    assert.equal(bodies[0].idempotency_key, 'K-LANDED', 'same key — the server replayed, no second charge');
    assert.equal(api.loadAttempt('ORD-1'), null, 'attempt cleared by the CONFIRMED (replayed) success');
    assert.equal(api.getNotice()?.text, 'paymentReceived', 'the guest sees their payment landed');
  });

  it('changed balance + definitive not-paid: the re-check clears the attempt, and only then a fresh quote is possible', async () => {
    const api = makePayHarness(guestSrc);
    api.setCheck({ ...PAY_CHECK, remaining_cents: 1500 });
    api.saveAttempt({ orderId: 'ORD-1', key: 'K-DEAD', mode: 'full', amount: 2000, tip: 300, remainingBefore: 2000, blocked: true, ts: Date.now() });
    api.setFetch(async (url: string) => {
      if (String(url).includes('/pay')) {
        // The original attempt definitively failed at the provider.
        return reply(409, { code: 'payment_failed' });
      }
      return billReply(api.getCheck());
    });
    await api.processPayment(async () => 'nonce-recheck', 'card');
    assert.equal(api.loadAttempt('ORD-1'), null,
      'a DEFINITIVE not-paid is the only changed-balance path that clears the key');
    assert.equal(api.getNotice()?.text, 'attemptFailed');
    assert.equal(api.payCents(), 1500, 'the fresh quote is the CURRENT balance');
  });

  it('a retry at an UNCHANGED balance re-sends the frozen attempt under its key, as before', async () => {
    const api = makePayHarness(guestSrc);
    api.setCheck({ ...PAY_CHECK }); // remaining 2000 == remainingBefore
    api.saveAttempt({ orderId: 'ORD-1', key: 'K-FROZEN', mode: 'full', amount: 1200, tip: 180, remainingBefore: 2000, blocked: false, ts: Date.now() });
    const bodies: Record<string, unknown>[] = [];
    api.setFetch(async (url: string, opts?: { body: string }) => {
      if (String(url).includes('/pay')) {
        bodies.push(JSON.parse(opts?.body || '{}'));
        return reply(200, { paymentId: 'pay-1', checkState: 'OPEN', remainingCents: 800 });
      }
      return billReply({ ...PAY_CHECK, remaining_cents: 800 });
    });
    await api.processPayment(async () => 'nonce-1', 'card');
    assert.equal(bodies.length, 1, 'the retry posted once');
    assert.equal(bodies[0].amount_cents, 1200, 'frozen amount re-sent at an unchanged balance');
    assert.equal(bodies[0].tip_cents, 180, 'frozen tip re-sent');
    assert.equal(bodies[0].idempotency_key, 'K-FROZEN', 'same idempotency key');
    assert.equal(api.loadAttempt('ORD-1'), null, 'attempt cleared after the confirmed success');
  });

  it('a fresh payment acts on the SELECTED check (its order id, its balance)', async () => {
    const api = makePayHarness(guestSrc);
    api.setCheck({ ...PAY_CHECK }); // as selected via the FPA-05 switcher
    const urls: string[] = [];
    const bodies: Record<string, unknown>[] = [];
    api.setFetch(async (url: string, opts?: { body: string }) => {
      if (String(url).includes('/pay')) {
        urls.push(String(url)); bodies.push(JSON.parse(opts?.body || '{}'));
        return reply(200, { paymentId: 'pay-2', checkState: 'OPEN', remainingCents: 0 });
      }
      return billReply(api.getCheck());
    });
    await api.processPayment(async () => 'nonce-2', 'card');
    assert.ok(urls[0].includes('/api/checks/ORD-1/pay'), 'payment posted against the selected check');
    assert.equal(bodies[0].amount_cents, 2000, 'amount is the selected check balance');
  });

  it('source pins: NO balance-change clear remains in processPayment; reconcileAttempt still never clears', () => {
    const proc = guestSrc.slice(guestSrc.indexOf('async function processPayment('), guestSrc.indexOf('// ---- render'));
    assert.ok(!proc.includes('check.remaining_cents !== a.remainingBefore'),
      'A-H1: the balance-comparison discard is gone — a stored attempt is only cleared by a definitive response branch');
    const rec = guestSrc.slice(guestSrc.indexOf('function reconcileAttempt()'), guestSrc.indexOf('function sweepAttempts()'));
    assert.ok(!rec.includes('clearAttempt'), 'F8-2 pin preserved: the poll path still never clears an attempt');
    assert.ok(rec.includes('Number.isFinite(a.remainingBefore)'), 'A-I3: legacy attempts without a basis never read as changed');
  });
});

describe('FB2 FPA-18 M3 — hanging payment calls time out and clear `paying`', () => {
  it('a hanging Square tokenize aborts the payment: notice shown, paying reset, no /pay post, no attempt stored', async () => {
    const api = makePayHarness(guestSrcFast);
    api.setCheck({ ...PAY_CHECK });
    // Fake Square SDK whose card tokenize never settles.
    const fakeCard = { attach: async () => { /* ok */ }, tokenize: () => new Promise(() => { /* hangs */ }) };
    api.setSquare({ payments: () => ({ card: async () => fakeCard }) });
    const payCalls: string[] = [];
    api.setFetch(async (url: string) => {
      if (String(url).includes('/card-config')) {
        return reply(200, { provider: 'square', publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } });
      }
      if (String(url).includes('/pay')) { payCalls.push(String(url)); return reply(200, {}); }
      return billReply(api.getCheck());
    });
    // Install the Square global inside the vm via the harness sandbox:
    // squareTokenize reaches window.Square through getSquarePayments.
    await api.processPayment(async () => {
      // Drive the REAL squareTokenize with a hanging card by way of a
      // token getter that mirrors the no-arg processPayment path.
      return api.squareTokenize({ publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } });
    }, 'card').catch(() => { /* processPayment handles its own errors */ });
    assert.equal(api.getPaying(), false, 'paying cleared after the timeout');
    assert.equal(api.getNotice()?.text, 'payTimedOut', 'the guest sees the timeout notice and can retry');
    assert.equal(payCalls.length, 0, 'no payment was posted');
    assert.equal(api.loadAttempt('ORD-1'), null, 'no attempt was stored for a tokenize that never produced a nonce');
  });

  it('loadScript rejects on timeout instead of hanging forever', async () => {
    const api = makePayHarness(guestSrcFast, { neverLoadScript: true });
    await assert.rejects(
      () => api.loadScript('https://example.invalid/never-loads.js'),
      /libraryFailed/,
      'a script that never loads rejects with the library failure',
    );
  });

  it('A-L2: a card()/attach() that lands AFTER the caller timeout is reused — never rebuilt', async () => {
    const api = makePayHarness(guestSrcFast);
    let cardCalls = 0;
    const slowCard = {
      attach: async () => { /* lands fine */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:slow' }),
    };
    api.setSquare({
      payments: () => ({
        card: async () => {
          cardCalls++;
          // Resolves at ~110ms; the (test-shrunk) caller bound is 60ms.
          await new Promise((r) => setTimeout(r, 110));
          return slowCard;
        },
      }),
    });
    const cfg = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the first caller is bounded and times out');
    const card = await api.ensureSquareCard(cfg);
    assert.equal(card, slowCard, 'the second caller picks up the SAME card when it lands');
    assert.equal(cardCalls, 1, 'payments.card() ran exactly once — no second card on #card-container');
  });

  it('A-M3: wallet tokenize is NOT on the 30s bound — a slow native-sheet authorization still returns its nonce', async () => {
    const api = makePayHarness(guestSrcFast); // 60ms card bounds; wallet safety bound shrunk to 200ms
    api.setWallet('apple', {
      tokenize: async () => {
        // The guest takes 150ms in the native sheet (Face ID prompt) —
        // far beyond the 60ms test bound the CARD wrapper would impose,
        // but inside the (shrunk) 200ms wallet safety bound.
        await new Promise((r) => setTimeout(r, 150));
        return { status: 'OK', token: 'cnon:wallet' };
      },
    });
    const token = await api.walletTokenize('apple');
    assert.equal(token, 'cnon:wallet', 'the wallet nonce survives a slow sheet authorization');
  });

  it('R2-L1: a wallet tokenize that NEVER settles is abandoned at the safety bound — `paying` resets', async () => {
    const api = makePayHarness(guestSrcFast); // wallet safety bound shrunk to 200ms
    api.setCheck({ ...PAY_CHECK });
    api.setWallet('apple', {
      // A dead SDK session: the sheet promise never settles — no
      // resolve, no reject, no cancel event.
      tokenize: () => new Promise(() => { /* never settles */ }),
    });
    await assert.rejects(() => api.walletTokenize('apple'), /payTimedOut/,
      'the safety bound rejects a wedged sheet promise');
    // Through processPayment the guest is not stranded: paying clears,
    // a notice shows, and nothing was charged or stored — tokenize
    // alone never charges, so abandoning its nonce loses nothing.
    const payCalls: string[] = [];
    api.setFetch(async (url: string) => {
      if (String(url).includes('/pay')) { payCalls.push(String(url)); return reply(200, {}); }
      return billReply(api.getCheck());
    });
    await api.processPayment(() => api.walletTokenize('apple'), 'wallet');
    assert.equal(api.getPaying(), false, 'paying resets after the safety bound fires');
    assert.equal(api.getNotice()?.text, 'payTimedOut', 'the guest sees the timeout notice and can retry');
    assert.equal(payCalls.length, 0, 'no payment was posted for an abandoned tokenize');
    assert.equal(api.loadAttempt('ORD-1'), null, 'no attempt was stored');
  });

  it('R2-L2: a genuinely HUNG card() is dropped after the SECOND consecutive timeout and rebuilt', async () => {
    const api = makePayHarness(guestSrcFast);
    let cardCalls = 0;
    const goodCard = {
      attach: async () => { /* lands fine */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:rebuilt' }),
    };
    api.setSquare({
      payments: () => ({
        card: async () => {
          cardCalls++;
          if (cardCalls === 1) return new Promise(() => { /* hung SDK: never settles */ });
          return goodCard;
        },
      }),
    });
    const cfg = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the first caller is bounded and times out');
    assert.equal(cardCalls, 1);
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the second caller still awaits the SAME promise (A-L2 reuse after ONE timeout)');
    assert.equal(cardCalls, 1, 'no rebuild after a single timeout — a slow create still lands exactly once');
    const card = await api.ensureSquareCard(cfg);
    assert.equal(card, goodCard, 'after the second timeout the dead promise is dropped and the card rebuilt');
    assert.equal(cardCalls, 2, 'payments.card() ran again for the rebuild');
  });

  it('R3-M1: a dropped card() that lands AFTER the rebuild destroys itself — exactly one live card', async () => {
    const api = makePayHarness(guestSrcFast);
    let cardCalls = 0;
    let resolveHung: (card: unknown) => void = () => {};
    const hungCard = {
      attachCalls: 0, destroyCalls: 0,
      attach: async () => { hungCard.attachCalls++; },
      destroy: () => { hungCard.destroyCalls++; },
      tokenize: async () => ({ status: 'OK', token: 'cnon:hung' }),
    };
    const goodCard = {
      attach: async () => { /* lands fine */ },
      destroy: () => { /* never called on the live card */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:rebuilt' }),
    };
    api.setSquare({
      payments: () => ({
        card: () => {
          cardCalls++;
          // Build 1's card() hangs until the test releases it — long
          // after two caller timeouts have dropped the build.
          if (cardCalls === 1) return new Promise((res) => { resolveHung = res as (c: unknown) => void; });
          return Promise.resolve(goodCard);
        },
      }),
    });
    const cfg = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the first caller is bounded and times out');
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the second timeout drops the hung build');
    const card = await api.ensureSquareCard(cfg);
    assert.equal(card, goodCard, 'the rebuild produced the live card');
    assert.equal(cardCalls, 2);
    // The dropped build's card() finally lands. Its generation is
    // stale, so it must destroy the card it created — never attach it,
    // never re-point squareCard at it.
    resolveHung(hungCard);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hungCard.destroyCalls, 1, 'the superseded card destroys itself when it lands');
    assert.equal(hungCard.attachCalls, 0, 'the superseded card never attaches — no second iframe');
    assert.equal(await api.ensureSquareCard(cfg), goodCard,
      'squareCard still points at the one live card the guest is typing in');
    assert.equal(cardCalls, 2, 'no further rebuild was triggered');
  });

  it('R3-M1: a dropped attach() that lands AFTER the rebuild is destroyed, not left live', async () => {
    const api = makePayHarness(guestSrcFast);
    let cardCalls = 0;
    let resolveAttach: () => void = () => {};
    const lateCard = {
      destroyCalls: 0,
      attach: () => new Promise<void>((res) => { resolveAttach = res; }),
      destroy: () => { lateCard.destroyCalls++; },
      tokenize: async () => ({ status: 'OK', token: 'cnon:late' }),
    };
    const goodCard = {
      attach: async () => { /* lands fine */ },
      destroy: () => { /* never called on the live card */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:rebuilt' }),
    };
    api.setSquare({
      payments: () => ({
        card: async () => {
          cardCalls++;
          return cardCalls === 1 ? lateCard : goodCard;
        },
      }),
    });
    const cfg = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the first caller times out while attach() hangs');
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the second timeout drops the build mid-attach');
    const card = await api.ensureSquareCard(cfg);
    assert.equal(card, goodCard, 'the rebuild produced the live card');
    // The dropped build's attach() now completes. The build notices
    // its generation is stale and destroys the card it just attached,
    // so exactly one card stays live on #card-container.
    resolveAttach();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(lateCard.destroyCalls, 1, 'the late-attached card is destroyed by its own build');
    assert.equal(await api.ensureSquareCard(cfg), goodCard,
      'squareCard still points at the live card');
    assert.equal(cardCalls, 2, 'no further rebuild was triggered');
  });

  it('R3-L1: a timeout followed by a genuine rejection does not carry the count into the next build', async () => {
    const api = makePayHarness(guestSrcFast);
    let cardCalls = 0;
    const slowCard = {
      attach: async () => { /* lands fine */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:slow-alive' }),
    };
    const thirdCard = {
      attach: async () => { /* lands fine */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:third' }),
    };
    api.setSquare({
      payments: () => ({
        card: async () => {
          cardCalls++;
          if (cardCalls === 1) {
            // Times the first caller out (60ms bound), then rejects
            // genuinely at ~100ms — the rejection clears the cached
            // promise but (before the fix) left the timeout count at 1.
            await new Promise((r) => setTimeout(r, 100));
            throw new Error('sdk rejection');
          }
          if (cardCalls === 2) {
            // Slow-but-alive: lands at ~110ms, beyond the 60ms bound.
            await new Promise((r) => setTimeout(r, 110));
            return slowCard;
          }
          return thirdCard;
        },
      }),
    });
    const cfg = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'build 1 times its caller out (count 1), then rejects genuinely');
    await new Promise((r) => setTimeout(r, 80)); // let the rejection land and clear the promise
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'build 2 starts with a fresh count: its first timeout must NOT drop it');
    assert.equal(cardCalls, 2, 'build 2 was created once and not dropped');
    const card = await api.ensureSquareCard(cfg);
    assert.equal(card, slowCard,
      'the slow-but-alive create survived its single timeout and is reused (A-L2)');
    assert.equal(cardCalls, 2, 'no rebuild — a carried-over count would have dropped build 2');
  });

  it('withTimeout is wired into card tokenize and the attach wait, and loadScript carries its 15s timeout', () => {
    const tok = guestSrc.slice(guestSrc.indexOf('async function squareTokenize('), guestSrc.indexOf('// ---- wallets'));
    assert.ok(tok.includes('withTimeout(card.tokenize(), TOKENIZE_TIMEOUT_MS'), 'card tokenize is bounded');
    const attach = guestSrc.slice(guestSrc.indexOf('async function ensureSquareCard('), guestSrc.indexOf('async function squareTokenize('));
    assert.ok(attach.includes('withTimeout(squareAttachPromise, TOKENIZE_TIMEOUT_MS'),
      'the caller wait on attach is bounded (A-L2: the operation itself is not raced)');
    // FB2-A round 7 (A-R6 L2): the drop deadline is 1.9 bounds on the
    // monotonic clock — pinned at the source seam because the margin
    // (0.1 bound) is below what the timing tests can measure.
    assert.ok(attach.includes('performance.now() - squareAttachStartedAt >= TOKENIZE_TIMEOUT_MS * 1.9'),
      'A7-L2: the drop deadline is 1.9x the bound, read on performance.now()');
    assert.ok(!attach.includes('Date.now() - squareAttachStartedAt'),
      'A7-L2: the build-age clock is not the wall clock');
    assert.ok(!attach.includes('withTimeout(payments.card()'), 'card creation is not raced against its own timeout');
    assert.ok(attach.includes('ensureSquareCard(cfg)'), 'M11 pin preserved: tokenize reuses the pre-attached card');
    const wt = guestSrc.slice(guestSrc.indexOf('async function walletTokenize('), guestSrc.indexOf('// Clover'));
    assert.ok(wt.includes('withTimeout(w.tokenize(), WALLET_TOKENIZE_TIMEOUT_MS'),
      'R2-L1: wallet tokenize carries the generous wedge-recovery bound');
    assert.ok(!wt.includes('withTimeout(w.tokenize(), TOKENIZE_TIMEOUT_MS'),
      'A-M3 pin: wallet tokenize is NOT on the 30s card tokenize bound');
    const ls = guestSrc.slice(guestSrc.indexOf('function loadScript('), guestSrc.indexOf('// Square: Web Payments SDK'));
    assert.ok(ls.includes('SCRIPT_LOAD_TIMEOUT_MS'), 'loadScript rejects on its timeout');
    assert.equal(guestSrc.split('payTimedOut:').length - 1, 5, 'payTimedOut exists in all five guest languages');
  });
});

describe('FB2-A round 6 — A-R5 L1/L2: elapsed-time drop deadline + the untested R3-M1 paths', () => {
  it('A6-L1: two CONCURRENT waiters timing out together do NOT drop a slow-but-alive build', async () => {
    const api = makePayHarness(guestSrcFast);
    let cardCalls = 0;
    let destroyCalls = 0;
    const slowCard = {
      attach: async () => { /* lands fine */ },
      destroy: () => { destroyCalls++; },
      tokenize: async () => ({ status: 'OK', token: 'cnon:slow-alive' }),
    };
    api.setSquare({
      payments: () => ({
        card: async () => {
          cardCalls++;
          // Lands at ~110ms: beyond ONE caller bound (60ms in tests)
          // but well inside the build's elapsed budget (2 x 60ms).
          await new Promise((r) => setTimeout(r, 110));
          return slowCard;
        },
      }),
    });
    const cfg = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    // Two waits OVERLAP on the same build (the pay footer's pre-attach
    // plus a Pay tap): both callers are bounded and both time out at
    // ~60ms — together they consume ONE bound of elapsed time, not two.
    const w1 = api.ensureSquareCard(cfg).then(() => 'resolved', (e: Error) => e.message);
    const w2 = api.ensureSquareCard(cfg).then(() => 'resolved', (e: Error) => e.message);
    assert.deepEqual(await Promise.all([w1, w2]), ['payTimedOut', 'payTimedOut'],
      'both concurrent callers stay bounded and time out');
    // The pre-fix counter dropped the build on the second strike
    // (~60ms into its 120ms budget): the landing card was destroyed
    // by the generation bump and the next caller rebuilt from
    // scratch. The elapsed deadline keeps the build — this caller
    // re-awaits the SAME promise and picks the card up as it lands.
    const card = await api.ensureSquareCard(cfg);
    assert.equal(card, slowCard, 'the original build survives concurrent timeouts and is reused');
    assert.equal(cardCalls, 1, 'payments.card() ran exactly once — no drop, no rebuild');
    assert.equal(destroyCalls, 0, 'the live card was never destroyed');
  });

  it('A6-L2: a caller whose wait overlaps the drop receives the null and falls through to the live build', async () => {
    const api = makePayHarness(guestSrcFast);
    let cardCalls = 0;
    let resolveHung: (card: unknown) => void = () => {};
    const hungCard = {
      attachCalls: 0, destroyCalls: 0,
      attach: async () => { hungCard.attachCalls++; },
      destroy: () => { hungCard.destroyCalls++; },
      tokenize: async () => ({ status: 'OK', token: 'cnon:hung' }),
    };
    const goodCard = {
      attach: async () => { /* lands fine */ },
      destroy: () => { /* never called on the live card */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:rebuilt' }),
    };
    api.setSquare({
      payments: () => ({
        card: () => {
          cardCalls++;
          if (cardCalls === 1) return new Promise((res) => { resolveHung = res as (c: unknown) => void; });
          return Promise.resolve(goodCard);
        },
      }),
    });
    const cfg = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    // Caller X starts the build and times out (~60ms; the build has
    // used half its elapsed budget, so it is NOT dropped yet).
    await assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the first caller is bounded and times out');
    // Caller Y starts on the SAME build; its timeout at ~120ms of
    // build age exhausts the budget and drops the build.
    const yRejected = assert.rejects(() => api.ensureSquareCard(cfg), /payTimedOut/,
      'the second caller times out as the build age crosses the deadline');
    // Caller A starts waiting at ~90ms — still on the doomed build,
    // with a wait window (~90-150ms) that spans the drop.
    await new Promise((r) => setTimeout(r, 30));
    const aPromise = api.ensureSquareCard(cfg);
    await yRejected; // the drop has now happened (generation bumped)
    // The dropped build's card() finally lands: it destroys its own
    // card and resolves NULL — inside A's still-open wait window.
    resolveHung(hungCard);
    const card = await aPromise;
    assert.equal(card, goodCard,
      'A receives the null and falls through to the live build — never a destroyed card, never null');
    assert.equal(hungCard.destroyCalls, 1, 'the dropped build destroyed its own late card');
    assert.equal(hungCard.attachCalls, 0, 'the dropped build never attached its card');
    assert.equal(cardCalls, 2, 'exactly one rebuild served the fall-through');
  });

  it('A6-L2: a payments-instance swap supersedes an in-flight build — its late card destroys itself', async () => {
    const api = makePayHarness(guestSrcFast);
    let resolveHung: (card: unknown) => void = () => {};
    let inst1Calls = 0;
    let inst2Calls = 0;
    const hungCard = {
      attachCalls: 0, destroyCalls: 0,
      attach: async () => { hungCard.attachCalls++; },
      destroy: () => { hungCard.destroyCalls++; },
      tokenize: async () => ({ status: 'OK', token: 'cnon:hung' }),
    };
    const newCard = {
      attach: async () => { /* lands fine */ },
      destroy: () => { /* never called on the live card */ },
      tokenize: async () => ({ status: 'OK', token: 'cnon:new' }),
    };
    // window.Square.payments() is called once per config key: the
    // first key builds instance 1 (whose card() hangs), the second
    // key instance 2.
    api.setSquare({
      payments: (key: string) => (key === 'pk-1'
        ? { card: () => { inst1Calls++; return new Promise((res) => { resolveHung = res as (c: unknown) => void; }); } }
        : { card: async () => { inst2Calls++; return newCard; } }),
    });
    const cfg1 = { publishableKey: 'pk-1', extra: { environment: 'sandbox', locationId: 'L1' } };
    const cfg2 = { publishableKey: 'pk-2', extra: { environment: 'sandbox', locationId: 'L1' } };
    // A build starts on instance 1; its caller times out (the build
    // itself keeps running).
    await assert.rejects(() => api.ensureSquareCard(cfg1), /payTimedOut/,
      'the instance-1 caller is bounded and times out');
    // The card config changes: getSquarePayments swaps the payments
    // instance, clears the cached build and bumps the generation.
    const card2 = await api.ensureSquareCard(cfg2);
    assert.equal(card2, newCard, 'the new instance builds the live card');
    // Instance 1's hung card() finally lands. Superseded: it destroys
    // the card it created — never attaches it, never re-points
    // squareCard at it.
    resolveHung(hungCard);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(hungCard.destroyCalls, 1, 'the superseded build destroys its late card');
    assert.equal(hungCard.attachCalls, 0, 'the superseded card never attaches');
    assert.equal(await api.ensureSquareCard(cfg2), newCard,
      'squareCard still points at the new instance\'s card');
    assert.equal(inst1Calls, 1, 'instance 1 built exactly once');
    assert.equal(inst2Calls, 1, 'instance 2 built exactly once');
  });
});

// --------------------------------------- R2-H1 (client) + R2-L3 (render) --
// Harness over the REAL claimAt + applyCheckClaims + renderSplitUI (the
// bill/order harnesses above stub claimAt with a copy; these tests exist
// precisely to exercise the shipped one).
const claimAtSrc = guestSrc.slice(
  guestSrc.indexOf('const itemFp'),
  guestSrc.indexOf('// ---- state'),
);
const splitUiSrc = guestSrc.slice(
  guestSrc.indexOf('function renderSplitUI()'),
  guestSrc.indexOf('function ownPayment()'),
);
assert.ok(claimAtSrc.includes('const claimAt'), 'claimAt slice found');
assert.ok(splitUiSrc.includes('renderSplitUI'), 'renderSplitUI slice found');

function makeClaimsUiHarness() {
  const sandbox: Record<string, unknown> = { console, setTimeout, clearTimeout };
  const ctx = vm.createContext(sandbox);
  const prelude = [
    'let check = null;',
    'let claimsByIdx = {};',
    'let items = {};',
    "let mode = 'items';",
    'const t = (key) => key;',
    'const esc = (s) => String(s ?? "");',
    'const formatMoney = (cents) => "$" + (cents / 100).toFixed(2);',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = {',
    '  claimAt, renderSplitUI, applyCheckClaims,',
    '  setCheck(c) { check = c; },',
    '  apply(c) { check = c; applyCheckClaims(c); },',
    '  getItems() { return items; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + claimAtSrc + '\n' + applyClaimsSrc + '\n' + splitUiSrc + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox as any).__api as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const SOUP_ITEM = { name: 'Soup', quantity: 1, amount_cents: 1200 };
const SALAD_ITEM = { name: 'Salad', quantity: 1, amount_cents: 800 };
const SOUP_FP = 'Soup|1|1200';
const claimsUiCheck = (itemsArr: unknown[], claims: unknown[]) => ({
  id: 'chk-1', square_order_id: 'ORD-1', state: 'OPEN', currency: 'CAD',
  total_cents: 4400, remaining_cents: 4400, items: itemsArr, tenders: [], item_claims: claims,
});
const paidRowAt = (idx: number, fp: string) => ({
  item_index: idx, item_fingerprint: fp, status: 'paid', mine: true, claimed_at: '2026-12-09T00:00:00Z',
});
const inputFor = (html: string, idx: number) => {
  const m = html.match(new RegExp(`<input[^>]*data-item="${idx}"[^>]*>`));
  assert.ok(m, `an item input renders for index ${idx}`);
  return m[0];
};

describe('FB2 round 3 — paid items render settled wherever the bill puts them', () => {
  it('R2-L3: a paid item at its own index renders disabled + ALREADY PAID, never checked', () => {
    const api = makeClaimsUiHarness();
    api.apply(claimsUiCheck([SOUP_ITEM], [paidRowAt(0, SOUP_FP)]));
    const html = api.renderSplitUI();
    const input = inputFor(html, 0);
    assert.ok(input.includes('disabled'), 'the paid item checkbox is disabled');
    assert.ok(!input.includes('checked'), 'the paid item is never rendered checked');
    assert.ok(html.includes('alreadyPaid'), 'the ALREADY PAID label renders');
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), {},
      'and the paid item is not in the pay selection');
  });

  it('R2-H1 (client): a paid item SHIFTED to a new index still renders settled there — and does not settle the item now at its old index', () => {
    const api = makeClaimsUiHarness();
    // The Soup was paid when it sat at index 0. A Salad line was added
    // above it at the POS, so the live bill is [Salad, Soup] while the
    // tombstone still names index 0.
    const c = claimsUiCheck([SALAD_ITEM, SOUP_ITEM], [paidRowAt(0, SOUP_FP)]);
    api.apply(c);
    const html = api.renderSplitUI();
    const soupInput = inputFor(html, 1);
    assert.ok(soupInput.includes('disabled'), 'the shifted paid Soup renders disabled at its NEW index');
    assert.ok(!soupInput.includes('checked'), 'the shifted paid Soup is not checked');
    assert.ok(html.includes('alreadyPaid'), 'the ALREADY PAID label follows the paid item');
    const saladInput = inputFor(html, 0);
    assert.ok(!saladInput.includes('disabled'),
      'the Salad now sitting at the tombstone\u2019s stale index renders FREE, not settled');
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), {},
      'neither item enters the pay selection');
  });

  it('R2-H1 (client): two identical lines, one paid — exactly one renders settled, the twin stays tappable and selectable', () => {
    const api = makeClaimsUiHarness();
    const c = claimsUiCheck([SOUP_ITEM, SOUP_ITEM], [paidRowAt(0, SOUP_FP)]);
    api.apply(c);
    const html = api.renderSplitUI();
    assert.ok(inputFor(html, 0).includes('disabled'), 'the paid occurrence renders settled');
    const twin = inputFor(html, 1);
    assert.ok(!twin.includes('disabled'), 'the unpaid identical twin stays tappable');
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), {},
      'the paid occurrence is not selected');

    // When the twin is then claimed live by THIS device, it — and only
    // it — enters the selection.
    const c2 = claimsUiCheck([SOUP_ITEM, SOUP_ITEM], [
      paidRowAt(0, SOUP_FP),
      { item_index: 1, item_fingerprint: SOUP_FP, status: 'claimed', mine: true, claimed_at: '2026-12-09T00:01:00Z' },
    ]);
    api.apply(c2);
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), { 1: true },
      'the live-claimed twin selects; the paid one still does not');
  });
});

// ------------------------------------------- R3-H1 (client truth table) --
// The round-3 phantom allocation settled the first paidCount occurrences
// of a fingerprint — double-counting a tombstone that already sits on a
// matching live line. The reviewer ran the shipped logic and produced
// the truth table below; every row is pinned here against the REAL
// claimAt (via the claims-UI harness), plus the render-level and
// live-claim cases.
describe('FB2 round 4 — R3-H1: claimAt subtracts placed tombstones before allocating phantoms', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const statuses = (api: any, itemsArr: unknown[], claims: unknown[]) => {
    api.apply(claimsUiCheck(itemsArr, claims));
    return itemsArr.map((_, idx) => {
      const c = api.claimAt(idx);
      return c ? c.status : 'free';
    });
  };

  it('truth table: [Soup, Soup] with the tombstone at 1 renders free, paid — the mirrored twin stays tappable', () => {
    const api = makeClaimsUiHarness();
    assert.deepEqual(statuses(api, [SOUP_ITEM, SOUP_ITEM], [paidRowAt(1, SOUP_FP)]),
      ['free', 'paid'],
      'the guest who paid the SECOND Soup settles only that occurrence');
    const html = api.renderSplitUI();
    assert.ok(!inputFor(html, 0).includes('disabled'),
      'the genuinely unpaid first twin renders tappable (the server accepts its claim: 1 < 2)');
    assert.ok(inputFor(html, 1).includes('disabled'), 'the paid second twin renders settled');
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), {},
      'neither occurrence enters the pay selection');
  });

  it('truth table: [Soup, Soup, Soup] with the tombstone at 2 renders free, free, paid', () => {
    const api = makeClaimsUiHarness();
    assert.deepEqual(statuses(api, [SOUP_ITEM, SOUP_ITEM, SOUP_ITEM], [paidRowAt(2, SOUP_FP)]),
      ['free', 'free', 'paid']);
  });

  it('truth table: [Soup, Soup, Soup] with tombstones at 1 and 2 renders free, paid, paid', () => {
    const api = makeClaimsUiHarness();
    assert.deepEqual(statuses(api, [SOUP_ITEM, SOUP_ITEM, SOUP_ITEM], [paidRowAt(1, SOUP_FP), paidRowAt(2, SOUP_FP)]),
      ['free', 'paid', 'paid']);
  });

  it('a live claim by another device on the unpaid twin keeps its own index — claimed, not settled, not free', () => {
    const api = makeClaimsUiHarness();
    const c = claimsUiCheck([SOUP_ITEM, SOUP_ITEM], [
      paidRowAt(1, SOUP_FP),
      { item_index: 0, item_fingerprint: SOUP_FP, status: 'claimed', mine: false, claimed_at: '2026-12-09T00:02:00Z' },
    ]);
    api.apply(c);
    assert.equal(api.claimAt(0)?.status, 'claimed',
      'the twin held live by another device reads as claimed — the phantom does not settle it');
    assert.equal(api.claimAt(1)?.status, 'paid', 'the paid twin reads settled');
    const html = api.renderSplitUI();
    assert.ok(inputFor(html, 0).includes('disabled'), 'the other device\u2019s claim locks the twin');
    assert.ok(html.includes('taken'), 'the taken label renders for the live claim');
    assert.ok(inputFor(html, 1).includes('disabled'), 'the paid twin renders settled');
    assert.deepEqual(JSON.parse(JSON.stringify(api.getItems())), {},
      'neither occurrence enters this device\u2019s pay selection');
  });

  it('a shifted phantom settles the row-less occurrence AFTER a live-claimed twin, not the claimed one', () => {
    const api = makeClaimsUiHarness();
    // Bill [Salad, Soup, Soup]: the paid Soup's tombstone still names
    // index 0 (now the Salad — a true phantom), and another device
    // holds a live claim on the Soup at index 1. The one phantom must
    // settle the only row-less Soup occurrence: index 2.
    const c = claimsUiCheck([SALAD_ITEM, SOUP_ITEM, SOUP_ITEM], [
      paidRowAt(0, SOUP_FP),
      { item_index: 1, item_fingerprint: SOUP_FP, status: 'claimed', mine: false, claimed_at: '2026-12-09T00:03:00Z' },
    ]);
    assert.deepEqual(statuses(api, [SALAD_ITEM, SOUP_ITEM, SOUP_ITEM], c.item_claims),
      ['free', 'claimed', 'paid'],
      'the claimed twin keeps its claim; the phantom lands on the remaining row-less occurrence');
  });
});
