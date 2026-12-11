// Fix Batch 2 — portal frontend (worker W11): FPA-15 M1/M2/M4/M5.
//
//   M1  settings copy must describe the UNGATED review flow
//       (2026-11-11 NO-GATING rule) — source pin.
//   M2  getLiveOrders fans out to the per-table flow ONLY when the
//       aggregate route is genuinely missing (404); status-less
//       abort/network errors and 429/5xx rethrow.
//   M4  loadOrderPayments renders PENDING payments in a distinct
//       "Pending / needs attention" section (amount + age).
//   M5  the link-check picker labels orders like the dashboard's
//       (id suffix · total · time · items) and Link goes through a
//       confirmation step (with a duplicate-total warning) before
//       PortalAPI.linkCheck is ever called.
//
// Harness style follows tests/fpa-highs.test.ts: slices of the shipped
// public/portal/app.js are evaluated VERBATIM in a node:vm context over
// stubbed DOM/network globals.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-portal-fe.test.ts
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const portalSrc = await readFile(new URL('../public/portal/app.js', import.meta.url), 'utf8');

// Shared helpers slice: $ / esc / money / num / timeAgo, verbatim.
const helpersSlice = portalSrc.slice(
  portalSrc.indexOf('const $ ='),
  portalSrc.indexOf('/* v0.10.6 (C3-7 Low): POS tender amounts'),
);
assert.ok(helpersSlice.includes('const timeAgo'), 'helpers slice located');

// Minimal DOM element stub: records innerHTML and click handlers.
function elStub(id: string) {
  return {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    disabled: false,
    dataset: {} as Record<string, string>,
    style: {} as Record<string, string>,
    handlers: {} as Record<string, () => unknown>,
    addEventListener(ev: string, fn: () => unknown) { this.handlers[ev] = fn; },
    querySelectorAll() { return []; },
    async click() { if (this.handlers.click) await this.handlers.click(); },
  };
}
type El = ReturnType<typeof elStub>;

function makeDom() {
  const els = new Map<string, El>();
  const el = (id: string): El => {
    if (!els.has(id)) els.set(id, elStub(id));
    return els.get(id) as El;
  };
  return { els, el, document: { getElementById: el } };
}

// ------------------------------------------------------------- FPA-15 M1 --
describe('FPA-15 M1 — settings review copy is ungated', () => {
  it('the new ungated sentence is present and the star-gated one is gone', () => {
    assert.ok(
      portalSrc.includes('Every guest sees this link after paying, whatever their rating — alongside a private feedback option.'),
      'ungated copy present',
    );
    assert.ok(!portalSrc.includes('Guests who rate 4-5 stars get this link'),
      'star-gated copy removed (NO-GATING rule)');
    assert.ok(!/rate [0-9]-[0-9] stars get/.test(portalSrc), 'no other star-gated variant remains');
  });
});

// ------------------------------------------------------------- FPA-15 M2 --
const liveSlice = portalSrc.slice(
  portalSrc.indexOf('async function mapCapped'),
  portalSrc.indexOf('function renderLiveOrders()'),
);
assert.ok(liveSlice.includes('async function getLiveOrders'), 'live-orders slice located');

function makeLiveHarness() {
  const sandbox: Record<string, unknown> = { console };
  const ctx = vm.createContext(sandbox);
  const prelude = [
    'let tablesCache = [];',
    'let detailCalls = 0;',
    'const PortalAPI = {',
    '  getOverview: async () => ({ tables: [], waiter_calls: [] }),',
    '  getOpenChecksDetail: async () => ({ orders: [], fetchedAt: 1, stale: false }),',
    '  getCheckDetail: async () => { detailCalls++; return { total_cents: 0, tenders: [], remaining_cents: 0, currency: "CAD" }; },',
    '};',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = {',
    '  getLiveOrders, PortalAPI,',
    '  detailCalls() { return detailCalls; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + liveSlice + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (sandbox as any).__api;
}

const TABLES = [
  { id: 't1', name: 'Table 1', state: 'PAYING', open_order_id: 'ORD1' },
  { id: 't2', name: 'Table 2', state: 'PAYING', open_order_id: 'ORD2' },
];

describe('FPA-15 M2 — getLiveOrders fans out only on a genuine 404', () => {
  it('a status-less error (abort/network) rethrows and never fans out', async () => {
    const api = makeLiveHarness();
    api.PortalAPI.getOverview = async () => ({ tables: TABLES, waiter_calls: [] });
    api.PortalAPI.getOpenChecksDetail = async () => { throw new Error('Network error — is the server reachable?'); };
    await assert.rejects(() => api.getLiveOrders(), /Network error/);
    assert.equal(api.detailCalls(), 0, 'no per-table fan-out on a status-less error');
  });

  it('429 and 5xx rethrow and never fan out', async () => {
    for (const status of [429, 500, 503]) {
      const api = makeLiveHarness();
      api.PortalAPI.getOverview = async () => ({ tables: TABLES, waiter_calls: [] });
      api.PortalAPI.getOpenChecksDetail = async () => {
        const e = new Error('Could not load open checks.') as Error & { status?: number };
        e.status = status;
        throw e;
      };
      await assert.rejects(() => api.getLiveOrders(), /Could not load open checks/);
      assert.equal(api.detailCalls(), 0, `no fan-out on ${status}`);
    }
  });

  it('a 404 (aggregate route genuinely missing) falls back to the per-table fan-out', async () => {
    const api = makeLiveHarness();
    api.PortalAPI.getOverview = async () => ({ tables: TABLES, waiter_calls: [] });
    api.PortalAPI.getOpenChecksDetail = async () => {
      const e = new Error('Could not load open checks.') as Error & { status?: number };
      e.status = 404;
      throw e;
    };
    api.PortalAPI.getCheckDetail = async () => {
      api.__count();
      return {
        total_cents: 5000,
        tenders: [{ amount_cents: 5500, tip_cents: 500 }],
        remaining_cents: 0,
        currency: 'CAD',
      };
    };
    // Count through the harness counter instead of the stub above.
    let counted = 0;
    api.__count = () => { counted++; };
    const out = await api.getLiveOrders();
    assert.equal(counted, 2, 'fan-out ran once per open table');
    assert.equal(out.orders.length, 2);
    assert.equal(out.orders[0].total, 5000);
    assert.equal(out.orders[0].paid, 5000, 'paid nets the tip out of the tender (F2-13)');
  });

  it('source pin: the fall-through is gated on status === 404 only', () => {
    assert.ok(liveSlice.includes('e.status !== 404'), 'only 404 falls through');
    assert.ok(!liveSlice.includes('e.status === 429 || e.status >= 500'),
      'the old 429/5xx-only rethrow (which let status-less errors fan out) is gone');
  });
});

// ------------------------------------------------------------- FPA-15 M4 --
const paymentsSlice = portalSrc.slice(
  portalSrc.indexOf('async function loadOrderPayments'),
  portalSrc.indexOf('/* One attempt = one idempotency key'),
);
assert.ok(paymentsSlice.includes('getCheckPayments'), 'payments slice located');

function makePaymentsHarness() {
  const { el, document } = makeDom();
  const sandbox: Record<string, unknown> = { console, document };
  const ctx = vm.createContext(sandbox);
  const prelude = [
    'let detailSeq = 1;',
    'const startRefund = () => {};',
    'const PortalAPI = { getCheckPayments: async () => ({ payments: [] }) };',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = { loadOrderPayments, PortalAPI };',
    '',
  ].join('\n');
  vm.runInContext(prelude + helpersSlice + '\n' + paymentsSlice + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { api: (sandbox as any).__api, box: el('order-payments') };
}

describe('FPA-15 M4 — PENDING payments are visible in their own section', () => {
  it('a PENDING row renders under "Pending / needs attention" with amount and age', async () => {
    const { api, box } = makePaymentsHarness();
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    api.PortalAPI.getCheckPayments = async () => ({
      payments: [
        { id: 'pay-ok', status: 'COMPLETED', amount_cents: 3000, tip_cents: 0, refunded_cents: 0, refundable_cents: 3000, currency: 'CAD', payer_label: 'Card ••42', created_at: twoHoursAgo },
        { id: 'pay-pend', status: 'PENDING', amount_cents: 2500, tip_cents: 0, currency: 'CAD', payer_label: 'Card ••99', created_at: twoHoursAgo },
      ],
    });
    await api.loadOrderPayments('CHK1', 1, 'Table 3');
    assert.ok(box.innerHTML.includes('<strong>Payments</strong>'), 'settled section still renders');
    assert.ok(box.innerHTML.includes('Pending / needs attention'), 'pending section heading renders');
    assert.ok(box.innerHTML.includes('$25.00'), 'pending amount shown');
    assert.ok(box.innerHTML.includes('2h ago'), 'pending age shown from created_at');
    assert.ok(box.innerHTML.includes('Card ••99'), 'pending payer label shown');
    const pendingPart = box.innerHTML.slice(box.innerHTML.indexOf('Pending / needs attention'));
    assert.ok(!pendingPart.includes('data-refund'), 'pending rows get no refund action');
  });

  it('a check with ONLY a pending payment still shows the pending section', async () => {
    const { api, box } = makePaymentsHarness();
    api.PortalAPI.getCheckPayments = async () => ({
      payments: [
        { id: 'pay-pend', status: 'PENDING', amount_cents: 1200, tip_cents: 200, currency: 'CAD', payer_label: 'Card ••99', created_at: new Date(Date.now() - 5 * 60000).toISOString() },
      ],
    });
    await api.loadOrderPayments('CHK1', 1, 'Table 3');
    assert.ok(box.innerHTML.includes('Pending / needs attention'), 'pending section renders on its own');
    assert.ok(box.innerHTML.includes('$14.00'), 'amount + tip shown');
    assert.ok(box.innerHTML.includes('5m ago'), 'age shown');
  });
});

// ------------------------------------------------------------- FPA-15 M5 --
const linkSlice = portalSrc.slice(
  portalSrc.indexOf('let linkBusy = false;'),
  portalSrc.indexOf('async function confirmFreeTable'),
);
assert.ok(linkSlice.includes('async function showLinkCheck'), 'link slice located');

const LINK_ORDERS = [
  { id: 'ORDER-AAA111', total_money: { amount: 4200, currency: 'CAD' }, items: '2× Burger, 1× Fries', created_at: '2026-12-09T12:30:00' },
  { id: 'ORDER-BBB222', total_money: { amount: 4200, currency: 'CAD' }, items: '1× Salad', created_at: '2026-12-09T13:05:00' },
  { id: 'ORDER-CCC333', total_money: { amount: 1800, currency: 'CAD' }, items: '1× Soup', created_at: '2026-12-09T13:20:00' },
];
const LINK_TABLE = { id: 'tbl-7', name: 'Table 7' };

function makeLinkHarness() {
  const { el, document } = makeDom();
  const sandbox: Record<string, unknown> = { console, document };
  const ctx = vm.createContext(sandbox);
  const prelude = [
    'let drawerSeq = 0;',
    'let drawerTable = null;',
    "let currentView = 'overview';",
    'let closed = false;',
    'const closeDrawer = () => { closed = true; };',
    'const renderView = async () => {};',
    'const renderOverview = async () => {};',
    'const alerts = [];',
    'const alert = (m) => { alerts.push(String(m)); };',
    'class AuthExpired extends Error {}',
    'const linkCalls = [];',
    'const PortalAPI = {',
    '  getOpenOrders: async () => [],',
    '  linkCheck: async (t, o) => { linkCalls.push([t, o]); },',
    '};',
    '',
  ].join('\n');
  const driver = [
    'globalThis.__api = {',
    '  showLinkCheck, linkOrderLabel, PortalAPI,',
    // Joined string: vm-realm arrays fail deepStrictEqual on prototypes.
    '  linkCalls() { return linkCalls.map((c) => c.join("|")).join(","); },',
    '  setTable(t) { drawerTable = t; },',
    '};',
    '',
  ].join('\n');
  vm.runInContext(prelude + helpersSlice + '\n' + linkSlice + '\n' + driver, ctx);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const api = (sandbox as any).__api;
  api.PortalAPI.getOpenOrders = async () => LINK_ORDERS;
  api.setTable(LINK_TABLE);
  return { api, el };
}

describe('FPA-15 M5 — link-check picker labels + confirmation step', () => {
  it('labels show id suffix, total, time and items summary', async () => {
    const { api, el } = makeLinkHarness();
    await api.showLinkCheck(LINK_TABLE);
    const html = el('drawer-body').innerHTML;
    assert.ok(html.includes('…AAA111'), 'id suffix in the label');
    assert.ok(html.includes('$42.00'), 'total in the label');
    assert.ok(html.includes(new Date('2026-12-09T12:30:00').toLocaleTimeString()), 'open time in the label');
    assert.ok(html.includes('2× Burger, 1× Fries'), 'items summary in the label');
    assert.equal(api.linkCalls(), '', 'rendering the picker never links');
  });

  it('Link shows a confirmation naming table + order, warns on a duplicate total, and only Confirm calls linkCheck', async () => {
    const { api, el } = makeLinkHarness();
    await api.showLinkCheck(LINK_TABLE);
    el('link-order').value = 'ORDER-AAA111';
    await el('btn-do-link').click();
    assert.equal(api.linkCalls(), '', 'linkCheck NOT called from the picker step');
    const confirmHtml = el('drawer-body').innerHTML;
    assert.ok(confirmHtml.includes('Confirm link'), 'confirmation step rendered');
    assert.ok(confirmHtml.includes('Table 7'), 'confirmation names the table');
    assert.ok(confirmHtml.includes('…AAA111'), 'confirmation names the specific order');
    assert.ok(/same total/.test(confirmHtml), 'duplicate-total warning shown (BBB222 is also $42.00)');
    await el('btn-confirm-link').click();
    assert.equal(api.linkCalls(), 'tbl-7|ORDER-AAA111',
      'Confirm — and only Confirm — calls linkCheck with the chosen order');
  });

  it('Back from the confirmation returns to the picker without linking', async () => {
    const { api, el } = makeLinkHarness();
    await api.showLinkCheck(LINK_TABLE);
    el('link-order').value = 'ORDER-CCC333';
    await el('btn-do-link').click();
    assert.ok(el('drawer-body').innerHTML.includes('Confirm link'), 'confirmation shown');
    assert.ok(!/same total/.test(el('drawer-body').innerHTML),
      'no duplicate-total warning for the unique $18.00 order');
    await el('btn-cancel-link').click();
    assert.equal(api.linkCalls(), '', 'Back never links');
    assert.ok(el('drawer-body').innerHTML.includes('Link a check to'), 'picker re-rendered');
  });

  it('source pin: getOpenOrders carries the open time for the labels', () => {
    assert.ok(portalSrc.includes('created_at: c.opened_at || c.created_at || null'),
      'opened_at mapped through to created_at');
  });
});
