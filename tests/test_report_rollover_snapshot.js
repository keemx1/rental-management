/**
 * Acceptance test — monthly-report snapshots and exact 06:00 rollover cut-off.
 *
 * 1. A report generated at the actual rollover execution time includes only
 *    payments posted on/before that timestamp.
 * 2. Closing freezes the report: later corrections/payments cannot rewrite the
 *    archived snapshot, but every genuine transaction stays in Payment History
 *    and in the live report.
 * 3. A payment made early but tagged for a FUTURE billing month stays in that
 *    future month (never double-counted into the month it was paid in).
 *
 * Fixtures: house 999982 / tenant ZZLRS-01, fully removed afterwards.
 */
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const store = require('../backend/storage/store');
const { query } = require('../backend/config/database');

const HOUSE = '999982';
const TENANT = 'ZZLRS-01';
const MONTH = '2026-10';
const CUTOFF = new Date('2026-11-01T06:00:00.000Z');
const BEFORE = '2026-10-31T23:59:00.000Z';
const AFTER = '2026-11-01T06:30:00.000Z';

let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra ? ` -> ${JSON.stringify(extra)}` : '')); }
}
function dataOf(row) {
  const d = row && row.report_data;
  return typeof d === 'string' ? JSON.parse(d) : (d || {});
}

async function cleanup() {
  const stmts = [
    `DELETE FROM payments WHERE tenant_code = $1`,
    `DELETE FROM monthly_reports WHERE house_paybill_number = $1`,
    `DELETE FROM tenants WHERE tenant_code = $1`,
    `DELETE FROM houses WHERE paybill_number = $1`,
  ];
  for (const sql of stmts) {
    try { await query(sql, [HOUSE === null ? null : sql.includes('tenant_code') ? TENANT : HOUSE]); } catch (_) {}
  }
}

async function pay(amount, ref, paymentDate, approvedAt, billingPeriod) {
  const p = await store.createPayment({
    tenant_id: TENANT, amount, payment_type: 'rent', status: 'Pending',
    mpesa_reference: ref, client_txn_id: `zzlrs-${ref}`, payment_mode: 'M-Pesa', source: 'manual',
  });
  if (p && p.error) throw new Error(`createPayment ${ref}: ${p.error}`);
  const a = await store.approvePayment(p.id);
  if (!a || a.error) throw new Error(`approvePayment ${ref}: ${a && a.error}`);
  await query(
    `UPDATE payments SET payment_date = $1, approved_at = $2, billing_period = $3 WHERE id = $4`,
    [paymentDate, approvedAt, billingPeriod, p.id]
  );
  return p.id;
}

async function main() {
  await cleanup();
  try {
    await query(
      `INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
       VALUES ($1, 'ZZ Rollover Snapshot', 1, 'unknown')`, [HOUSE]
    );
    const t = await store.createTenant({
      tenant_code: TENANT, name: 'ZZ Rollover Tenant', phone_number: '+254700000999',
      property_name: 'ZZ Rollover Snapshot', house_id: HOUSE, rent_amount: 10000,
      garbage_fee_amount: 0, water_charge_amount: 0, deposit_amount: 0,
      move_in_date: '2026-09-01', rent_due_date: '2026-10-05', status: 'Active',
    });
    if (t && t.error) throw new Error(`createTenant: ${t.error}`);

    // Posted BEFORE the 06:00 rollover: belongs in the archived month.
    await pay(5000, 'ZZLRS-BEFORE', '2026-10-20', BEFORE, MONTH);
    // Posted AFTER the 06:00 rollover: genuine, but must not rewrite October.
    await pay(5000, 'ZZLRS-AFTER', '2026-10-31', AFTER, MONTH);
    // Paid in October but allocated to November: future month only.
    await pay(3000, 'ZZLRS-FUTURE', '2026-10-28', BEFORE, '2026-11');

    // ── 1. Snapshot at the real execution timestamp ──────────────────────────
    const snap = await store.generateMonthlyReport(MONTH, HOUSE, CUTOFF);
    const snapData = dataOf(snap);
    check(Number(snapData.revenue?.total_collected) === 5000,
      `1. 06:00 snapshot contains only the payment posted by then (got ${snapData.revenue?.total_collected})`);
    check(Number(snapData.revenue?.payment_count) === 1,
      `1b. snapshot counts one payment, not the later one (got ${snapData.revenue?.payment_count})`);
    check(new Date(snap.generated_at).toISOString() === CUTOFF.toISOString(),
      `1c. snapshot uses the single execution timestamp (got ${snap.generated_at})`);

    const closed = await store.closeMonthlyReport(MONTH, HOUSE, CUTOFF);
    check(closed && closed.status === 'Closed' && new Date(closed.closed_at).toISOString() === CUTOFF.toISOString(),
      `2. closed month is frozen at the rollover timestamp (got ${closed && closed.status} / ${closed && closed.closed_at})`);

    // ── 2. Later activity cannot mutate the closed snapshot ──────────────────
    const refreshed = await store.generateMonthlyReport(MONTH, HOUSE, new Date(AFTER));
    check(refreshed && refreshed.snapshot_preserved === true,
      `3. later refresh preserves the historical snapshot (got ${refreshed && refreshed.snapshot_preserved})`);
    const afterClose = await store.closeMonthlyReport(MONTH, HOUSE, new Date(AFTER));
    check(afterClose && afterClose.snapshot_preserved === true,
      `3b. re-close does not rewrite closed_at (got ${afterClose && afterClose.closed_at})`);
    const frozenData = dataOf(refreshed);
    check(Number(frozenData.revenue?.total_collected) === 5000,
      `3c. archived closing balance still 5,000 after later payment (got ${frozenData.revenue?.total_collected})`);

    // Live reporting is honestly updated; no genuine transaction is discarded.
    const liveOct = await store.buildMonthlyReportData(MONTH, HOUSE);
    check(Number(liveOct.revenue.total_collected) === 10000,
      `4. live October report includes the post-rollover payment (got ${liveOct.revenue.total_collected})`);
    const payments = (await query(
      `SELECT mpesa_reference, approved_at FROM payments WHERE tenant_code = $1 ORDER BY id`, [TENANT]
    )).rows;
    check(payments.length === 3 && payments.some((p) => p.mpesa_reference === 'ZZLRS-AFTER'),
      `4b. all three genuine payments remain in history (got ${payments.length})`);

    // ── 3. Future-month allocation ───────────────────────────────────────────
    check(Number(liveOct.revenue.total_collected) === 10000,
      `5. early-paid November rent is NOT counted in October (got ${liveOct.revenue.total_collected})`);
    const liveNov = await store.buildMonthlyReportData('2026-11', HOUSE);
    check(Number(liveNov.revenue.total_collected) === 3000,
      `5b. future-tagged payment appears only in November (got ${liveNov.revenue.total_collected})`);
  } finally {
    await cleanup();
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('FAILURES:');
    for (const f of failures) console.log(' - ' + f);
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error('FATAL', e); process.exitCode = 1; });
