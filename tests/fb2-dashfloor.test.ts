// Fix Batch 2 (worker W3) — dashboard reports + floor + device (pg-mem).
//
// Covers:
//  FPA-03 M1: daily buckets use the LOCATION timezone; export times are
//             rendered in that zone and labelled with its name.
//  FPA-03 M2: waiter-response pairing sorts numerically and is bounded
//             (ack after the call, before the table's next call, used once).
//  FPA-03 M4: metrics/export share one window fetch behind a 30s cache.
//  FPA-06 M2: floor returns every open check per table + open_check_count,
//             open_order_id stays the newest check's ref.
//  FPA-06 M3: open waiter calls expire after 4h; acked calls drop out.
//  FPA-07 M1: device state poll: a call_waiter older than 4h is not pending.
//  FPA-07 M2: the exported print-job expiry sweep fails stale jobs without
//             any device poll.
//
// Run: PG_MEM=1 npx tsx --test tests/fb2-dashfloor.test.ts
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import ExcelJS from 'exceljs';

process.env.PG_MEM = '1';
process.env.STAFF_API_TOKEN = 'test-staff-token';
if (!process.env.ENCRYPTION_KEY) process.env.ENCRYPTION_KEY = '0'.repeat(64);

const { migrate } = await import('../src/migrate.js');
const { query } = await import('../src/db.js');
const { encryptSecret } = await import('../src/crypto.js');
const { buildApp } = await import('../src/index.js');
const { hashToken } = await import('../src/routes/portal.js');
const { dayInTz, formatInTz } = await import('../src/routes/dashboard.js');
const { hashPassword } = await import('../src/crypto.js');
const { runPrintJobExpirySweep } = await import('../src/routes/device.js');
const { WAITER_CALL_MAX_AGE_MS } = await import('../src/services/floor.js');

const MERCHANT = 'm-fb2';
const LOC_A = 'loc-fb2-a'; // Pacific/Auckland
const LOC_B = 'loc-fb2-b'; // waiter pairing
const LOC_C = 'loc-fb2-c'; // floor + device
const TA1 = randomUUID();
const TB1 = randomUUID();
const TB2 = randomUUID();
const TC1 = randomUUID();
const TC2 = randomUUID();
const TC3 = randomUUID();
const DEV1 = randomUUID();
const DEV_TOKEN = 'fb2-dev-token';
const STAFF = { authorization: 'Bearer test-staff-token' };
let recentCallId = '';

async function seedLocation(loc: string, name: string, tz: string) {
  await query(
    `INSERT INTO locations(id, merchant_id, pos_type, pos_location_ref, square_location_id, name, currency, timezone)
     VALUES ($1,$2,'square',$5,$5,$3,'CAD',$4)`,
    [loc, MERCHANT, name, tz, 'SQ-' + loc],
  );
}
async function seedTable(id: string, loc: string, name: string) {
  await query(`INSERT INTO tables(id, location_id, name, qr_token, state) VALUES ($1,$2,$3,$4,'FREE')`, [
    id,
    loc,
    name,
    'tok-' + name,
  ]);
}
async function seedCheck(tableId: string, state: string, total: number, ref: string, createdAt?: string) {
  const id = randomUUID();
  await query(
    `INSERT INTO checks(id, table_id, pos_type, external_check_ref, square_order_id, merchant_id, state, total_cents, currency, created_at)
     VALUES ($1,$2,'square',$3,$3,$4,$5,$6,'CAD',COALESCE($7, now()))`,
    [id, tableId, ref, MERCHANT, state, total, createdAt ?? null],
  );
  return id;
}
async function seedPayment(checkId: string, amount: number, tip: number, createdAt?: string) {
  await query(
    `INSERT INTO payments(id, check_id, amount_cents, tip_cents, split_mode, status, idempotency_key, created_at)
     VALUES ($1,$2,$3,$4,'full','COMPLETED',$5,COALESCE($6, now()))`,
    [randomUUID(), checkId, amount, tip, randomUUID(), createdAt ?? null],
  );
}
async function seedEvent(tableId: string, type: string, createdAt: string | Date) {
  const id = randomUUID();
  await query(`INSERT INTO events(id, table_id, type, created_at) VALUES ($1,$2,$3,$4)`, [id, tableId, type, createdAt]);
  return id;
}

async function seed() {
  await migrate();
  await query(
    `INSERT INTO merchants(id, pos_type, external_merchant_ref, access_token_enc, refresh_token_enc)
     VALUES ($1,'square','sq-merchant',$2,$3)`,
    [MERCHANT, encryptSecret('x'), encryptSecret('x')],
  );

  // LOC_A — FPA-03 M1/M4. Payment at 2027-01-14T20:00Z is Jan 15 in
  // Auckland (UTC+13) but Jan 14 in UTC/Vancouver.
  await seedLocation(LOC_A, 'Auckland House', 'Pacific/Auckland');
  await seedTable(TA1, LOC_A, 'A1');
  const ca1 = await seedCheck(TA1, 'COMPLETED', 0, 'SQ-A1');
  await seedPayment(ca1, 10000, 500, '2027-01-14T20:00:00.000Z');
  await query(`INSERT INTO feedback(id, location_id, check_id, rating, comment) VALUES ($1,$2,$3,5,'Lovely')`, [
    randomUUID(),
    LOC_A,
    ca1,
  ]);

  // LOC_B — FPA-03 M2.
  await seedLocation(LOC_B, 'Pairing House', 'America/Vancouver');
  await seedTable(TB1, LOC_B, 'B1');
  await seedTable(TB2, LOC_B, 'B2');
  // B1: call Sun 22:00Z; acks Mon 01:00Z and Sun 23:00Z. A toString() sort
  // ("Mon…" < "Sun…") would pick the Mon ack (3h); the correct earliest
  // ack is Sun 23:00 (1h = 3600s).
  await seedEvent(TB1, 'call_waiter', '2026-12-06T22:00:00.000Z');
  await seedEvent(TB1, 'waiter_ack', '2026-12-07T01:00:00.000Z');
  await seedEvent(TB1, 'waiter_ack', '2026-12-06T23:00:00.000Z');
  // B2: calls 10:00 and 10:10, ONE ack at 10:15. The ack belongs to the
  // second call (300s); the first call stays open (bounded pairing).
  await seedEvent(TB2, 'call_waiter', '2026-12-08T10:00:00.000Z');
  await seedEvent(TB2, 'call_waiter', '2026-12-08T10:10:00.000Z');
  await seedEvent(TB2, 'waiter_ack', '2026-12-08T10:15:00.000Z');

  // LOC_C — FPA-06 M2/M3 + FPA-07 M1/M2.
  await seedLocation(LOC_C, 'Floor House', 'America/Vancouver');
  await seedTable(TC1, LOC_C, 'C1');
  await seedTable(TC2, LOC_C, 'C2');
  await seedTable(TC3, LOC_C, 'C3');
  // C1: two OPEN checks — older SQ-OLD (total 3000, paid 1000+200 tip) and
  // newer SQ-NEW (total 5000, paid 2000). Tender amounts include tip.
  const cold = await seedCheck(TC1, 'OPEN', 3000, 'SQ-OLD', '2026-12-09T10:00:00.000Z');
  const cnew = await seedCheck(TC1, 'OPEN', 5000, 'SQ-NEW', '2026-12-09T11:00:00.000Z');
  await seedPayment(cold, 1000, 200);
  await seedPayment(cnew, 2000, 0);
  // C2: one fresh unacked call, one 5h-old unacked call (expired), one
  // acked call.
  const now = Date.now();
  recentCallId = await seedEvent(TC2, 'call_waiter', new Date(now - 10 * 60_000));
  await seedEvent(TC2, 'call_waiter', new Date(now - 5 * 60 * 60_000));
  await seedEvent(TC2, 'call_waiter', new Date(now - 30 * 60_000));
  await seedEvent(TC2, 'waiter_ack', new Date(now - 20 * 60_000));
  // C3: paired device whose newest call is 5h old (FPA-07 M1).
  await query(`INSERT INTO devices(id, location_id, table_id, token_hash) VALUES ($1,$2,$3,$4)`, [
    DEV1,
    LOC_C,
    TC3,
    hashToken(DEV_TOKEN),
  ]);
  await seedEvent(TC3, 'call_waiter', new Date(now - 5 * 60 * 60_000));
}

describe('fix batch 2 W3: dashboard + floor + device', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let app: any;
  before(async () => {
    await seed();
    app = await buildApp();
  });

  it('FPA-03 M1 helpers: dayInTz buckets by the given zone', () => {
    assert.equal(dayInTz('2027-01-14T20:00:00.000Z', 'Pacific/Auckland'), '2027-01-15');
    assert.equal(dayInTz('2027-01-14T20:00:00.000Z', 'America/Vancouver'), '2027-01-14');
    assert.equal(WAITER_CALL_MAX_AGE_MS, 4 * 60 * 60 * 1000);
  });

  it('FPA-03 M1: metrics daily buckets by location timezone, not UTC', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dashboard/metrics?location_id=${LOC_A}&days=90`,
      headers: STAFF,
    });
    assert.equal(res.statusCode, 200);
    const { daily } = JSON.parse(res.body);
    const row = daily.find((d: { date: string }) => d.date === '2027-01-15');
    assert.ok(row, `expected a 2027-01-15 (Auckland) bucket, got ${JSON.stringify(daily)}`);
    assert.equal(row.revenue_cents, 10500);
    assert.equal(row.checks, 1);
    assert.ok(!daily.some((d: { date: string }) => d.date === '2027-01-14'), 'UTC date must not appear');
  });

  it('FPA-03 M1: export Generated + Feedback Date are labelled with the location zone', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dashboard/export.xlsx?location_id=${LOC_A}&days=7`,
      headers: STAFF,
    });
    assert.equal(res.statusCode, 200);
    const wb = new ExcelJS.Workbook();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await wb.xlsx.load(Buffer.from(res.rawPayload) as any);
    const summary = wb.getWorksheet('Summary')!;
    let generated: unknown = null;
    summary.eachRow((row) => {
      if (row.getCell(1).value === 'Generated') generated = row.getCell(2).value;
    });
    assert.match(String(generated), /Pacific\/Auckland/, `Generated cell must name the zone, got ${String(generated)}`);
    const fb = wb.getWorksheet('Feedback')!;
    assert.match(String(fb.getRow(1).getCell(1).value), /Pacific\/Auckland/);
    const dailyWs = wb.getWorksheet('Daily Breakdown')!;
    assert.equal(dailyWs.getRow(2).getCell(1).value, '2027-01-15');
  });

  it('FPA-03 M4: a second metrics call inside the TTL serves the cached window', async () => {
    const url = `/api/dashboard/metrics?location_id=${LOC_A}&days=30`;
    const first = await app.inject({ method: 'GET', url, headers: STAFF });
    const sum1 = JSON.parse(first.body).daily.reduce((s: number, d: { revenue_cents: number }) => s + d.revenue_cents, 0);
    assert.equal(sum1, 10500);
    const c = await seedCheck(TA1, 'COMPLETED', 0, 'SQ-A2');
    await seedPayment(c, 7000, 0, '2027-01-14T21:00:00.000Z');
    const second = await app.inject({ method: 'GET', url, headers: STAFF });
    const sum2 = JSON.parse(second.body).daily.reduce((s: number, d: { revenue_cents: number }) => s + d.revenue_cents, 0);
    assert.equal(sum2, 10500, 'within 30s the cached window must be served, not a re-query');
  });

  it('FPA-03 M2: pairing is chronological, bounded by the next call, acks used once', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dashboard/metrics?location_id=${LOC_B}&days=7`,
      headers: STAFF,
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.body);
    // B1 pairs at 3600s (Sun 23:00 ack, not the Mon ack); B2 pairs at 300s.
    assert.equal(body.answered_calls, 2);
    assert.equal(body.open_calls, 1);
    assert.equal(body.avg_waiter_response_secs, 1950);
  });

  it('FPA-06 M2: floor returns all open checks per table; open_order_id stays newest', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dashboard/overview?location_id=${LOC_C}`,
      headers: STAFF,
    });
    assert.equal(res.statusCode, 200);
    const { tables } = JSON.parse(res.body);
    const c1 = tables.find((t: { id: string }) => t.id === TC1);
    assert.equal(c1.open_order_id, 'SQ-NEW');
    assert.equal(c1.open_check_count, 2);
    assert.equal(c1.open_checks.length, 2);
    assert.equal(c1.open_checks[0].ref, 'SQ-NEW');
    assert.equal(c1.open_checks[0].total_cents, 5000);
    assert.equal(c1.open_checks[0].paid_cents, 2000);
    assert.equal(c1.open_checks[1].ref, 'SQ-OLD');
    assert.equal(c1.open_checks[1].total_cents, 3000);
    assert.equal(c1.open_checks[1].paid_cents, 1000);
    // Table-level paid_cents sums ALL open checks — the same rows the
    // open_checks list exposes, so floor and drawer can no longer disagree.
    assert.equal(c1.paid_cents, 3000);
  });

  it('FPA-06 M3: open waiter calls expire after 4h and acked calls drop out', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/dashboard/overview?location_id=${LOC_C}`,
      headers: STAFF,
    });
    assert.equal(res.statusCode, 200);
    const { waiter_calls } = JSON.parse(res.body);
    assert.equal(waiter_calls.length, 1);
    assert.equal(waiter_calls[0].id, recentCallId);
    assert.equal(waiter_calls[0].table_id, TC2);
  });

  it('FPA-07 M1: device state — a 5h-old call is not pending, a fresh one is', async () => {
    const stale = await app.inject({
      method: 'GET',
      url: '/api/device/state',
      headers: { authorization: `Bearer ${DEV_TOKEN}` },
    });
    assert.equal(stale.statusCode, 200);
    assert.equal(JSON.parse(stale.body).service_state, 'none');
    await seedEvent(TC3, 'call_waiter', new Date(Date.now() - 60_000));
    const fresh = await app.inject({
      method: 'GET',
      url: '/api/device/state',
      headers: { authorization: `Bearer ${DEV_TOKEN}` },
    });
    assert.equal(JSON.parse(fresh.body).service_state, 'pending');
  });

  it('FPA-07 M2: the background sweep expires stale print jobs with no device poll', async () => {
    const staleId = randomUUID();
    const freshId = randomUUID();
    await query(
      `INSERT INTO print_jobs(id, device_id, location_id, table_id, lines, status, created_at)
       VALUES ($1,$2,$3,$4,'[]','pending',$5)`,
      [staleId, DEV1, LOC_C, TC3, new Date(Date.now() - 20 * 60_000)],
    );
    await query(
      `INSERT INTO print_jobs(id, device_id, location_id, table_id, lines, status, created_at)
       VALUES ($1,$2,$3,$4,'[]','pending',$5)`,
      [freshId, DEV1, LOC_C, TC3, new Date(Date.now() - 60_000)],
    );
    const swept = await runPrintJobExpirySweep();
    assert.ok(swept >= 1);
    const r = await query<{ id: string; status: string }>(`SELECT id, status FROM print_jobs WHERE id IN ($1,$2)`, [
      staleId,
      freshId,
    ]);
    const byId = new Map(r.rows.map((x) => [x.id, x.status]));
    assert.equal(byId.get(staleId), 'failed');
    assert.equal(byId.get(freshId), 'pending');
  });

  it('B-L3: formatInTz renders local midnight as 00:xx, never 24:xx', () => {
    // 2026-12-09T07:30Z is 00:30 in America/Vancouver (UTC-7).
    const out = formatInTz('2026-12-09T07:30:00.000Z', 'America/Vancouver');
    assert.match(out, /00:30/, `midnight hour must render as 00 (hourCycle h23), got "${out}"`);
    assert.doesNotMatch(out, /24:30/, 'hour12:false renders 24:xx at midnight in some ICU builds');
  });

  it('B-L4: with >1000 acks in the window, the NEWEST acks survive the LIMIT (a fresh acked call drops out)', async () => {
    const LOC_D = 'loc-fb2-d';
    const TD1 = randomUUID();
    await seedLocation(LOC_D, 'Ack Overflow House', 'America/Vancouver');
    await seedTable(TD1, LOC_D, 'D1');
    const now = Date.now();
    // An old call, acked promptly; then 1003 more acks; then a fresh
    // call acked 30s later. Total acks = 1005 > the query's LIMIT 1000.
    await seedEvent(TD1, 'call_waiter', new Date(now - 50 * 60_000));
    await seedEvent(TD1, 'waiter_ack', new Date(now - 49 * 60_000));
    for (let i = 0; i < 1003; i++) {
      await seedEvent(TD1, 'waiter_ack', new Date(now - 48 * 60_000 + i * 1000));
    }
    await seedEvent(TD1, 'call_waiter', new Date(now - 90_000));
    await seedEvent(TD1, 'waiter_ack', new Date(now - 60_000));
    const res = await app.inject({
      method: 'GET',
      url: `/api/dashboard/overview?location_id=${LOC_D}`,
      headers: STAFF,
    });
    assert.equal(res.statusCode, 200, res.body);
    const { waiter_calls } = JSON.parse(res.body);
    assert.equal(waiter_calls.length, 0,
      'both calls are acked; ascending ack order would drop the newest ack and resurrect the fresh call');
  });

  it('B-M6: an owner can set the location timezone; invalid zones 400; the value round-trips', async () => {
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id, must_change_password)
       VALUES ($1,'tz-owner@fb2.example',$2,'owner',$3,false)`,
      [randomUUID(), await hashPassword('tz-pass-1234'), LOC_A],
    );
    const login = await app.inject({
      method: 'POST', url: '/api/portal/login',
      payload: { email: 'tz-owner@fb2.example', password: 'tz-pass-1234' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const auth = { authorization: `Bearer ${JSON.parse(login.body).token as string}` };

    const bad = await app.inject({
      method: 'PATCH', url: `/api/locations/${LOC_A}`, headers: auth,
      payload: { timezone: 'Not/AZone' },
    });
    assert.equal(bad.statusCode, 400, bad.body);

    const ok = await app.inject({
      method: 'PATCH', url: `/api/locations/${LOC_A}`, headers: auth,
      payload: { timezone: 'America/Toronto' },
    });
    assert.equal(ok.statusCode, 200, ok.body);
    const row = await query<{ timezone: string }>(`SELECT timezone FROM locations WHERE id = $1`, [LOC_A]);
    assert.equal(row.rows[0].timezone, 'America/Toronto', 'the timezone persisted');
    const list = await app.inject({ method: 'GET', url: '/api/locations', headers: auth });
    assert.equal(list.statusCode, 200, list.body);
    const listed = JSON.parse(list.body).locations.find((l: { id: string }) => l.id === LOC_A);
    assert.equal(listed.timezone, 'America/Toronto', 'GET /api/locations exposes the timezone for the settings UI');
  });

  it('R2-L5: the timezone setter stores the CANONICAL zone and rejects fixed offsets', async () => {
    await query(
      `INSERT INTO portal_users(id, email, password_hash, role, location_id, must_change_password)
       VALUES ($1,'tz2-owner@fb2.example',$2,'owner',$3,false)`,
      [randomUUID(), await hashPassword('tz2-pass-1234'), LOC_B],
    );
    const login = await app.inject({
      method: 'POST', url: '/api/portal/login',
      payload: { email: 'tz2-owner@fb2.example', password: 'tz2-pass-1234' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const auth = { authorization: `Bearer ${JSON.parse(login.body).token as string}` };
    const stored = async () =>
      (await query<{ timezone: string }>(`SELECT timezone FROM locations WHERE id = $1`, [LOC_B])).rows[0].timezone;

    // Case variant: accepted, but the canonical name is what persists.
    const lower = await app.inject({
      method: 'PATCH', url: `/api/locations/${LOC_B}`, headers: auth,
      payload: { timezone: 'america/toronto' },
    });
    assert.equal(lower.statusCode, 200, lower.body);
    assert.equal(await stored(), 'America/Toronto', 'a case variant canonicalizes instead of persisting verbatim');

    // Alias: resolves to the canonical zone.
    const alias = await app.inject({
      method: 'PATCH', url: `/api/locations/${LOC_B}`, headers: auth,
      payload: { timezone: 'Canada/Eastern' },
    });
    assert.equal(alias.statusCode, 200, alias.body);
    const aliasCanonical = new Intl.DateTimeFormat('en-CA', { timeZone: 'Canada/Eastern' }).resolvedOptions().timeZone;
    assert.equal(await stored(), aliasCanonical, 'an alias stores its canonical zone');
    assert.notEqual(await stored(), 'Canada/Eastern', 'the raw alias is not what persists');

    // Fixed offsets are not restaurant timezones (wrong half the year
    // under DST): both the bare-offset and Etc/GMT shapes 400, and the
    // stored value is untouched.
    for (const bad of ['+05:00', 'Etc/GMT+5']) {
      const res = await app.inject({
        method: 'PATCH', url: `/api/locations/${LOC_B}`, headers: auth,
        payload: { timezone: bad },
      });
      assert.equal(res.statusCode, 400, `${bad} must be rejected`);
    }
    assert.equal(await stored(), aliasCanonical, 'rejected offsets leave the stored zone unchanged');
  });
});
