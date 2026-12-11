// Owner/staff dashboard API: live table map, sales snapshot, service metrics.
// Staff-only, and always scoped to ONE location (location_id is required).
// Metrics are computed in JS from the events table (portable across Postgres/pg-mem).
import { FastifyInstance } from 'fastify';
import ExcelJS from 'exceljs';
import { query } from '../db.js';
import { WAITER_CALL_MAX_AGE_MS, getOpenWaiterCalls, getTables, timeMs } from '../services/floor.js';
import { badRequest } from '../http.js';
import { scopedLocationId, staffOnly } from '../auth.js';

interface Ev {
  table_id: string | null;
  check_id: string | null;
  type: string;
  // timestamptz arrives as a Date from pg and as a string from pg-mem.
  created_at: string | Date;
}

function avgSeconds(pairs: Array<[string, string]>): number | null {
  if (pairs.length === 0) return null;
  const total = pairs.reduce((s, [a, b]) => s + (new Date(b).getTime() - new Date(a).getTime()) / 1000, 0);
  return Math.round(total / pairs.length);
}

// ---- FPA-03 M1: location-timezone day bucketing + labelled export times ----

const DEFAULT_TZ = 'America/Vancouver';

/** YYYY-MM-DD of `value` in `timeZone` (never the server's UTC date). */
export function dayInTz(value: string | Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value instanceof Date ? value : new Date(value));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Human datetime in `timeZone`; callers append the zone name so an export
 *  cell is never an ambiguous unlabelled server time (FPA-03 M1). */
export function formatInTz(value: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    // FB2 correction (B-L3): hourCycle 'h23', not hour12:false — the
    // latter can render midnight as "24:xx" in some ICU builds.
    hourCycle: 'h23',
  }).format(value instanceof Date ? value : new Date(value));
}

function validTz(tz: string | null | undefined): string {
  if (tz) {
    try {
      new Intl.DateTimeFormat('en-CA', { timeZone: tz });
      return tz;
    } catch { /* fall through to the default */ }
  }
  return DEFAULT_TZ;
}

async function getLocationTz(locationId: string): Promise<string> {
  const r = await query<{ timezone: string | null }>(`SELECT timezone FROM locations WHERE id = $1`, [locationId]);
  return validTz(r.rows[0]?.timezone);
}

// ---- FPA-03 M4: one shared payments fetch per window + 30s cache -----------

interface WindowPayment {
  table_id: string;
  check_id: string;
  amount_cents: number;
  tip_cents: number;
  created_at: string | Date;
}
interface WindowRefund {
  table_id: string | null;
  amount_cents: number;
  created_at: string | Date;
}
interface WindowData {
  since: string;
  payments: WindowPayment[];
  refunds: WindowRefund[];
  tables: Array<{ id: string; name: string }>;
}

/** Fetch the window's payments, refunds and tables ONCE, in parallel. The
 *  old code re-queried all payments separately for the daily and per-table
 *  breakdowns (and again on export), aggregating sequentially (FPA-03 M4). */
async function fetchWindow(locationId: string, sinceIso: string): Promise<WindowData> {
  const [pays, refs, tables] = await Promise.all([
    query<WindowPayment>(
      `SELECT c.table_id, p.check_id, p.amount_cents, p.tip_cents, p.created_at
       FROM payments p
       JOIN checks c ON c.id = p.check_id
       JOIN tables t ON t.id = c.table_id
       WHERE t.location_id = $1 AND p.status IN ('AUTHORIZED', 'COMPLETED') AND p.created_at >= $2`,
      [locationId, sinceIso],
    ),
    // LEFT JOIN: the daily breakdown counts every completed refund of the
    // location (its historical rule); the per-table breakdown uses the
    // check's table where one resolves.
    query<WindowRefund>(
      `SELECT c.table_id, r.amount_cents, r.created_at
       FROM refunds r
       LEFT JOIN checks c ON c.id = r.check_id
       WHERE r.location_id = $1 AND r.status = 'COMPLETED' AND r.created_at >= $2`,
      [locationId, sinceIso],
    ),
    query<{ id: string; name: string }>(
      `SELECT id, name FROM tables WHERE location_id = $1 ORDER BY name`,
      [locationId],
    ),
  ]);
  return { since: sinceIso, payments: pays.rows, refunds: refs.rows, tables: tables.rows };
}

// Short per-location in-memory cache (30s TTL, keyed by location+window),
// following the open-checks detail cache pattern in src/routes/staff.ts.
// The window is anchored at first fetch, so a burst of Reports loads and an
// export click share one computation instead of re-scanning payments.
const WINDOW_CACHE_TTL_MS = 30_000;
// FB2 correction (B-M5): the cache is also BOUNDED. Entries used to be
// removed only on failure or same-key overwrite — a key (location ×
// days 1–90) that was never requested again kept its full window of
// payment/refund rows in memory forever, and any authenticated user
// could grow the map by varying `days`. Expired entries are now swept
// on every write, and the map is hard-capped (oldest evicted first).
const WINDOW_CACHE_MAX_ENTRIES = 64;
const windowCache = new Map<string, { at: number; data: Promise<WindowData> }>();

function pruneWindowCache(now: number): void {
  for (const [k, v] of windowCache) {
    if (now - v.at >= WINDOW_CACHE_TTL_MS) windowCache.delete(k);
  }
  while (windowCache.size > WINDOW_CACHE_MAX_ENTRIES) {
    const oldest = windowCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    windowCache.delete(oldest);
  }
}

function getWindow(locationId: string, windowDays: number): Promise<WindowData> {
  const key = `${locationId}|${windowDays}`;
  const hit = windowCache.get(key);
  if (hit && Date.now() - hit.at < WINDOW_CACHE_TTL_MS) return hit.data;
  const since = new Date(Date.now() - windowDays * 86400000).toISOString();
  const data = fetchWindow(locationId, since);
  windowCache.set(key, { at: Date.now(), data });
  pruneWindowCache(Date.now());
  // A failed fetch must not poison the cache for the whole TTL.
  data.catch(() => {
    if (windowCache.get(key)?.data === data) windowCache.delete(key);
  });
  return data;
}

export interface DailyRow {
  date: string; // YYYY-MM-DD in the LOCATION's timezone (FPA-03 M1)
  checks: number;
  revenue_cents: number; // payments that day minus refunds that day
  avg_tip_cents: number; // average tip per settled check that day
}

/** Real per-day breakdown from the shared window data (FPA-03 M4),
 *  bucketed by the location's local date (FPA-03 M1). */
function dailyBreakdown(data: WindowData, timeZone: string): DailyRow[] {
  const byDay = new Map<string, { checks: Set<string>; revenue: number; tips: number }>();
  for (const p of data.payments) {
    const d = dayInTz(p.created_at, timeZone);
    if (!byDay.has(d)) byDay.set(d, { checks: new Set(), revenue: 0, tips: 0 });
    const row = byDay.get(d)!;
    row.checks.add(p.check_id);
    row.revenue += p.amount_cents + p.tip_cents;
    row.tips += p.tip_cents;
  }
  for (const r of data.refunds) {
    const d = dayInTz(r.created_at, timeZone);
    if (!byDay.has(d)) byDay.set(d, { checks: new Set(), revenue: 0, tips: 0 });
    byDay.get(d)!.revenue -= r.amount_cents;
  }
  return [...byDay.entries()]
    .map(([date, v]) => ({
      date,
      checks: v.checks.size,
      revenue_cents: v.revenue,
      avg_tip_cents: v.checks.size > 0 ? Math.round(v.tips / v.checks.size) : 0,
    }))
    .sort((a, b) => (a.date < b.date ? 1 : -1));
}

export interface TableRow {
  table_id: string;
  table_name: string;
  revenue_cents: number; // payments (amount+tip) in window minus refunds in window
  checks: number;        // distinct settled checks in window
  avg_bill_cents: number;
  tips_cents: number;
  share_pct: number;     // % of the location's total revenue in window
}

/** Idea 5 — per-table revenue analytics: which tables actually make money.
 *  Same convention as dailyBreakdown (settled payments minus completed
 *  refunds, aggregated in JS from the shared window data, FPA-03 M4).
 *  Every table of the location is returned — zero-revenue tables included,
 *  so the floor heatmap is complete. */
function tableBreakdown(data: WindowData): TableRow[] {
  const agg = new Map<string, { checks: Set<string>; revenue: number; tips: number }>();
  for (const t of data.tables) agg.set(t.id, { checks: new Set(), revenue: 0, tips: 0 });
  for (const p of data.payments) {
    const a = agg.get(p.table_id);
    if (!a) continue;
    a.checks.add(p.check_id);
    a.revenue += p.amount_cents + p.tip_cents;
    a.tips += p.tip_cents;
  }
  for (const r of data.refunds) {
    if (!r.table_id) continue;
    const a = agg.get(r.table_id);
    if (a) a.revenue -= r.amount_cents;
  }
  const totalRevenue = [...agg.values()].reduce((s, a) => s + Math.max(0, a.revenue), 0);
  return data.tables
    .map((t) => {
      const a = agg.get(t.id)!;
      return {
        table_id: t.id,
        table_name: t.name,
        revenue_cents: a.revenue,
        checks: a.checks.size,
        avg_bill_cents: a.checks.size > 0 ? Math.round(a.revenue / a.checks.size) : 0,
        tips_cents: a.tips,
        share_pct: totalRevenue > 0 ? Math.round((Math.max(0, a.revenue) / totalRevenue) * 1000) / 10 : 0,
      };
    })
    .sort((x, y) => y.revenue_cents - x.revenue_cents || x.table_name.localeCompare(y.table_name));
}

export interface EventStats {
  avg_settlement_secs: number | null;
  settled_checks: number;
  avg_waiter_response_secs: number | null;
  answered_calls: number;
  open_calls: number;
}

/** Service stats from the events stream (settlement + waiter response). */
async function eventStats(locationId: string, sinceIso: string): Promise<EventStats> {
  const r = await query<Ev>(
    `SELECT e.table_id, e.check_id, e.type, e.created_at FROM events e
     JOIN tables t ON t.id = e.table_id
     WHERE e.created_at >= $1 AND t.location_id = $2
     ORDER BY e.created_at`,
    [sinceIso, locationId],
  );
  const evs = r.rows;
  const firstPay = new Map<string, string>(); // check_id -> at
  const paid = new Map<string, string>();
  const callsByTable = new Map<string, Array<{ at: string; ms: number }>>();
  const acksByTable = new Map<string, number[]>(); // table_id -> ack times (ms)
  for (const e of evs) {
    const at = e.created_at instanceof Date ? e.created_at.toISOString() : e.created_at;
    if (e.type === 'first_payment' && e.check_id && !firstPay.has(e.check_id)) firstPay.set(e.check_id, at);
    if (e.type === 'paid' && e.check_id && !paid.has(e.check_id)) paid.set(e.check_id, at);
    if (e.type === 'call_waiter' && e.table_id) {
      const list = callsByTable.get(e.table_id) ?? [];
      list.push({ at, ms: timeMs(e.created_at) });
      callsByTable.set(e.table_id, list);
    }
    if (e.type === 'waiter_ack' && e.table_id) {
      const list = acksByTable.get(e.table_id) ?? [];
      list.push(timeMs(e.created_at));
      acksByTable.set(e.table_id, list);
    }
  }
  const settlementPairs: Array<[string, string]> = [];
  for (const [cid, at] of firstPay) if (paid.has(cid)) settlementPairs.push([at, paid.get(cid)!]);
  // FPA-03 M2: waiter-response pairing. Acks are sorted with a NUMERIC
  // comparator on epoch ms — timestamptz arrives as Date objects, whose
  // default sort compares toString() text ("Fri…", "Mon…") and scrambles
  // chronology. Pairing is BOUNDED: an ack pairs with a call only if it is
  // after the call, before the SAME table's next call, and within
  // WAITER_CALL_MAX_AGE_MS (4h — past that the call is expired, FPA-06 M3);
  // each ack is consumed at most once (monotonic per-table pointer).
  const responsePairs: Array<[string, string]> = [];
  let totalCalls = 0;
  for (const [table, calls] of callsByTable) {
    calls.sort((a, b) => a.ms - b.ms);
    const acks = (acksByTable.get(table) ?? []).sort((a, b) => a - b);
    totalCalls += calls.length;
    let ai = 0;
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      const nextCallMs = i + 1 < calls.length ? calls[i + 1].ms : Number.POSITIVE_INFINITY;
      while (ai < acks.length && acks[ai] <= call.ms) ai++;
      if (ai < acks.length && acks[ai] < nextCallMs && acks[ai] - call.ms <= WAITER_CALL_MAX_AGE_MS) {
        responsePairs.push([call.at, new Date(acks[ai]).toISOString()]);
        ai++;
      }
    }
  }
  return {
    avg_settlement_secs: avgSeconds(settlementPairs),
    settled_checks: settlementPairs.length,
    avg_waiter_response_secs: avgSeconds(responsePairs),
    answered_calls: responsePairs.length,
    open_calls: totalCalls - responsePairs.length,
  };
}

export async function dashboardRoutes(app: FastifyInstance) {
  app.get('/api/dashboard/overview', staffOnly, async (req) => {
    const { location_id } = req.query as { location_id?: string };
    // v0.6.5 (C-2): portal users only ever see their own location's floor.
    const scopedId = scopedLocationId(req, location_id);
    const tables = await getTables(scopedId);
    const waiter_calls = await getOpenWaiterCalls(scopedId, 20);
    return { tables, waiter_calls };
  });

  app.get('/api/dashboard/metrics', staffOnly, async (req) => {
    const { location_id, days } = req.query as { location_id?: string; days?: string };
    const scopedId = scopedLocationId(req, location_id);
    const windowDays = Math.min(Math.max(parseInt(days ?? '7', 10) || 7, 1), 90);
    // FPA-03 M4: one shared window fetch (30s-cached) feeds both breakdowns;
    // the independent reads (location, event stats) run in parallel instead
    // of the old sequential chain of per-breakdown payment re-queries.
    const win = await getWindow(scopedId, windowDays);
    // F7-L1: the portal's Reports page formats money with this currency —
    // it used to hard-code CAD, mislabeling every amount for a USD
    // location. FPA-03 M1: the same row now also carries the timezone.
    const [loc, stats] = await Promise.all([
      query<{ currency: string; timezone: string | null }>(`SELECT currency, timezone FROM locations WHERE id = $1`, [scopedId]),
      eventStats(scopedId, win.since),
    ]);
    const tz = validTz(loc.rows[0]?.timezone);
    return {
      window_days: windowDays,
      currency: loc.rows[0]?.currency ?? 'CAD',
      ...stats,
      daily: dailyBreakdown(win, tz),
      tables: tableBreakdown(win),
    };
  });

  // Excel export (owner ask, 2026-10-21): everything on the Reports page —
  // Summary, Daily Breakdown, Revenue by Table, guest Feedback — as one
  // .xlsx for the selected range, downloadable any time. Portal users are
  // scoped to their own location, same rule as /api/feedback.
  app.get('/api/dashboard/export.xlsx', staffOnly, async (req, reply) => {
    const u = req.portalUser;
    const { location_id, days } = req.query as { location_id?: string; days?: string };
    let locId = location_id;
    if (u) {
      if (location_id && location_id !== u.location_id) throw badRequest('not your location');
      locId = u.location_id;
    }
    if (!locId) throw badRequest('location_id is required');
    const windowDays = Math.min(Math.max(parseInt(days ?? '7', 10) || 7, 1), 90);

    // FPA-03 M4: the export shares the metrics window fetch + cache instead
    // of re-querying all payments twice more; independent reads in parallel.
    const winP = getWindow(locId, windowDays);
    const locP = query<{ name: string; timezone: string | null }>(`SELECT name, timezone FROM locations WHERE id = $1`, [locId]);
    const [win, loc] = await Promise.all([winP, locP]);
    const tz = validTz(loc.rows[0]?.timezone);
    const [stats, fb] = await Promise.all([
      eventStats(locId, win.since),
      query<{ rating: number; comment: string | null; created_at: string }>(
        `SELECT rating, comment, created_at FROM feedback WHERE location_id = $1 AND created_at >= $2 ORDER BY created_at DESC LIMIT 500`,
        [locId, win.since],
      ),
    ]);
    const daily = dailyBreakdown(win, tz);
    const tables = tableBreakdown(win);
    const totalRevenue = daily.reduce((s, d) => s + d.revenue_cents, 0);
    const totalChecks = daily.reduce((s, d) => s + d.checks, 0);
    const totalTips = tables.reduce((s, t) => s + t.tips_cents, 0);
    const moneyFmt = '"$"#,##0.00';
    const mins = (secs: number | null) => (secs === null ? '—' : `${(secs / 60).toFixed(1)} min`);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Smart Table';
    wb.created = new Date();

    const summary = wb.addWorksheet('Summary');
    summary.columns = [{ width: 28 }, { width: 42 }];
    summary.addRow(['Smart Table — Reports']).font = { bold: true, size: 14 };
    const srows: Array<[string, string | number, boolean]> = [
      ['Location', loc.rows[0]?.name ?? locId, false],
      ['Range', windowDays === 1 ? 'Last 24 hours' : `Last ${windowDays} days`, false],
      // FPA-03 M1: rendered in the location's timezone AND labelled with
      // the zone name — never an ambiguous unlabelled server time.
      ['Generated', `${formatInTz(new Date(), tz)} (${tz})`, false],
      ['Total revenue', totalRevenue / 100, true],
      ['Settled checks', totalChecks, false],
      ['Total tips', totalTips / 100, true],
      ['Avg settlement time', mins(stats.avg_settlement_secs), false],
      ['Avg waiter response', mins(stats.avg_waiter_response_secs), false],
      ['Open waiter calls', stats.open_calls, false],
    ];
    for (const [k, v, isMoney] of srows) {
      const row = summary.addRow([k, v]);
      row.getCell(1).font = { bold: true };
      if (isMoney) row.getCell(2).numFmt = moneyFmt;
    }

    const dailyWs = wb.addWorksheet('Daily Breakdown');
    dailyWs.columns = [{ width: 14 }, { width: 12 }, { width: 16 }, { width: 14 }];
    dailyWs.addRow(['Date', 'Checks', 'Revenue', 'Avg Tip']).font = { bold: true };
    for (const d of daily) {
      const row = dailyWs.addRow([d.date, d.checks, d.revenue_cents / 100, d.avg_tip_cents / 100]);
      row.getCell(3).numFmt = moneyFmt;
      row.getCell(4).numFmt = moneyFmt;
    }

    const tableWs = wb.addWorksheet('Revenue by Table');
    tableWs.columns = [{ width: 14 }, { width: 16 }, { width: 16 }, { width: 14 }, { width: 14 }, { width: 10 }];
    tableWs.addRow(['Table', 'Revenue', 'Settled Checks', 'Avg Bill', 'Tips', 'Share']).font = { bold: true };
    for (const t of tables) {
      const row = tableWs.addRow([t.table_name, t.revenue_cents / 100, t.checks, t.avg_bill_cents / 100, t.tips_cents / 100, t.share_pct / 100]);
      row.getCell(2).numFmt = moneyFmt;
      row.getCell(4).numFmt = moneyFmt;
      row.getCell(5).numFmt = moneyFmt;
      row.getCell(6).numFmt = '0.0%';
    }

    const fbWs = wb.addWorksheet('Feedback');
    fbWs.columns = [{ width: 30 }, { width: 10 }, { width: 80 }];
    // FPA-03 M1: the Date column is labelled with the location's timezone
    // and every cell is rendered in that zone.
    fbWs.addRow([`Date (${tz})`, 'Rating', 'Comment']).font = { bold: true };
    for (const f of fb.rows) {
      fbWs.addRow([formatInTz(f.created_at, tz), f.rating, f.comment ?? '']);
    }

    const buf = await wb.xlsx.writeBuffer();
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="smart-table-report-last-${windowDays}-days.xlsx"`)
      .send(Buffer.from(buf as unknown as ArrayBuffer));
  });
}
