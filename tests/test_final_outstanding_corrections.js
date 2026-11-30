/**
 * Focused regression: evidence-gated final outstanding balance corrections.
 *
 * The corrections are derived on read from receipts, allocations and audit
 * markers; no stored payment, receipt, allocation or tenancy record is changed.
 * This suite is read-only: no payment is approved, no message is sent and no
 * document is regenerated.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const assert = require('assert');
const path = require('path');
const store = require('../backend/storage/store');
const { query } = require('../backend/config/database');
const { validateEnhancedReportSync } = require('../backend/services/reportSync');
const messages = require('../backend/services/messages');

const BASE_URL = process.env.TEST_BASE_URL || 'http://127.0.0.1:3003';
const PERIOD = '2026-11';
const TEST_USER = { username: 'admin', password: 'admin123' };
const CASES = {
  C201: { balance: 5400, status: 'PARTIAL' },
  BH22: { balance: 1400, status: 'PARTIAL' },
  BH45: { balance: 0, status: 'PAID' },
  EX304: { balance: 0, status: 'PAID' },
  EX502: { balance: 0, status: 'PAID' },
  SS3: { balance: 0, status: 'PAID' },
  C502: { balance: 0, status: null },
  BH41: { balance: 3200, status: null },
  MA9: { balance: 24500, status: null },
};

async function login() {
  const r = await fetch(`${BASE_URL}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(TEST_USER),
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok || !b.token) throw new Error(`login failed ${r.status}: ${JSON.stringify(b)}`);
  return b.token;
}

async function api(token, url) {
  const r = await fetch(`${BASE_URL}${url}`, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  });
  const b = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${url} failed ${r.status}: ${JSON.stringify(b)}`);
  return b;
}

async function count(table) {
  const r = await query(`SELECT COUNT(*)::int AS n FROM ${table}`);
  return Number(r.rows[0].n || 0);
}

function eq(actual, expected, message) {
  assert.strictEqual(Number(actual), Number(expected), message);
}

async function main() {
  const paymentsBefore = await count('payments');
  const messagesBefore = await count('message_logs');
  const token = await login();

  // ── profile surface: same scoped context as dashboard/statement ────────
  for (const [code, expected] of Object.entries(CASES)) {
    const profile = await api(token, `/api/tenants/${code}/profile?period=${PERIOD}`);
    assert.ok(profile && profile.summary, `${code} profile missing`);
    eq(profile.summary.balance, expected.balance, `${code} profile balance mismatch`);
    if (expected.status) {
      assert.strictEqual(profile.summary.balance_status, expected.status,
        `${code} profile status mismatch`);
    }
    const ctx = profile.summary.final_outstanding_context;
    assert.ok(ctx && ctx.period === PERIOD, `${code} final outstanding context missing`);
  }

  // C201: KES 200 is a component, never the outstanding balance.
  const c201 = await api(token, `/api/tenants/C201/profile?period=${PERIOD}`);
  assert.match(c201.summary.final_outstanding_context.adjustments
    .map((a) => a.kind).join(','), /deposit_shortfall/, 'C201 audit adjustment missing');
  assert.notStrictEqual(c201.summary.balance, 200, 'C201 garbage component shown as balance');

  // BH22: water-only invoice payable this cycle adds 1,200 to the 200 rent.
  const bh22 = await api(token, `/api/tenants/BH22/profile?period=${PERIOD}`);
  assert.ok(bh22.summary.final_outstanding_context.evidence.water_invoices
    .includes('GEHPM-WTR-202610-000096'), 'BH22 water invoice evidence missing');

  // EX304: the December authority must not project onto the November cycle.
  const ex304 = await api(token, `/api/tenants/EX304/profile?period=${PERIOD}`);
  assert.ok(ex304.summary.final_outstanding_context.adjustments
    .some((a) => a.kind === 'cycle_scoped_settlement'), 'EX304 cycle scope missing');
  const audit = await api(token, '/api/reconciliation/tenants/EX304/audit');
  assert.ok(JSON.stringify(audit).includes('counters authoritative'), 'EX304 audit marker missing');

  // ── enhanced monthly JSON + sync gate ──────────────────────────────────
  const reportRes = await api(token, `/api/monthly-reports/${PERIOD}/enhanced`);
  assert.ok(reportRes && reportRes.report, 'enhanced report response missing');
  assert.ok(reportRes.sync_validation.ok,
    `enhanced report sync failed: ${JSON.stringify(reportRes.sync_validation.failures)}`);
  assert.ok(reportRes.sync_validation.checks.length >= 36, 'sync gate lost checks');
  const units = reportRes.report.units;
  const unit = (code) => units.find((u) => u.tenant_code === code);

  eq(unit('C201').rent_due, 30200, 'C201 Rent Due');
  eq(unit('C201').rent_paid, 24800, 'C201 effective Rent Paid');
  eq(unit('C201').rent_paid_cash, 30000, 'C201 cash stays intact');
  eq(unit('C201').prior_credit, -5200, 'C201 signed prior credit');
  eq(unit('C201').balance, 5400, 'C201 report balance');

  eq(unit('BH22').rent_due, 11400, 'BH22 Rent Due includes water');
  eq(unit('BH22').rent_paid, 10000, 'BH22 Rent Paid');
  eq(unit('BH22').balance, 1400, 'BH22 report balance');

  eq(unit('BH45').rent_due, 200, 'BH45 Rent Due');
  eq(unit('BH45').rent_paid, 200, 'BH45 effective Rent Paid');
  eq(unit('BH45').balance, 0, 'BH45 November cleared');

  eq(unit('EX304').rent_due, 80200, 'EX304 Rent Due');
  eq(unit('EX304').rent_paid, 80200, 'EX304 effective Rent Paid');
  eq(unit('EX304').rent_paid_cash, 81000, 'EX304 cash stays intact');
  eq(unit('EX304').prior_credit, -800, 'EX304 December advance signed out of November');
  eq(unit('EX304').balance, 0, 'EX304 November cleared');

  for (const code of ['EX502', 'SS3']) eq(unit(code).balance, 0, `${code} report balance`);

  eq(unit('BH41').rent_due, 17200, 'BH41 Rent Due uses the signed 2,000 water invoice');
  eq(unit('BH41').rent_paid, 14000, 'BH41 effective Rent Paid');
  eq(unit('BH41').rent_paid_cash, 17200, 'BH41 cash stays intact');
  eq(unit('BH41').prior_credit, -3200, 'BH41 signed prior credit from allocation');
  eq(unit('BH41').balance, 3200, 'BH41 report balance matches receipt allocation');

  // Direct sync check keeps the workbook gate independently testable.
  const direct = await store.buildEnhancedMonthlyReport(PERIOD);
  const sync = validateEnhancedReportSync(direct);
  assert.strictEqual(sync.ok, true, `direct sync failed: ${JSON.stringify(sync.failures)}`);

  // ── statement + invoice PDF data surfaces ──────────────────────────────
  for (const [code, expected] of Object.entries(CASES)) {
    const tenant = await store.getTenant(code);
    assert.ok(tenant, `${code} tenant missing`);
    const statement = await store.getTenantStatement(code, PERIOD);
    const invoice = await store.getRentInvoiceData(code, PERIOD);
    eq(statement.summary.outstanding_balance, expected.balance, `${code} statement balance`);
    eq(invoice.closing_balance, expected.balance, `${code} invoice closing balance`);
    if (expected.status && expected.balance === 0) {
      assert.ok(invoice.final_outstanding_context, `${code} invoice context missing`);
    }
  }

  // ── receipt + payment-confirmation surfaces ────────────────────────────
  const receiptCases = [
    ['C201', 5400, 'Garbage KES 200, Rent KES 29,800, Outstanding KES 5,400'],
    ['BH22', 1400, 'remaining balance is KES 1,400'],
    ['EX502', 0, 'fully paid with no outstanding balance'],
    ['MA9', 24500, 'remaining balance is KES 24,500'],
  ];
  for (const [code, balance, phrase] of receiptCases) {
    const tenant = await store.getTenant(code);
    const r = await query(
      `SELECT id, amount, payment_type, billing_period::text AS billing_period,
              payment_date::text AS payment_date, receipt_number, mpesa_reference,
              allocation_breakdown::text AS allocation_breakdown
         FROM payments
        WHERE tenant_code = $1 AND status = 'Approved'
        ORDER BY payment_date DESC NULLS LAST, id DESC LIMIT 1`, [code]);
    const payment = r.rows[0];
    assert.ok(payment, `${code} approved payment missing`);
    let allocation = null;
    try { allocation = JSON.parse(payment.allocation_breakdown || 'null'); } catch (_) {}
    assert.ok(allocation, `${code} allocation missing`);
    eq(await store.getReceiptFinalBalance(tenant, payment, allocation), balance,
      `${code} receipt display balance`);
    const ctx = await store.getReceiptFinalContext(tenant, payment, allocation);
    const body = messages.buildPaymentConfirmation(tenant, payment, allocation, null, ctx);
    assert.ok(body.includes(phrase), `${code} message phrase missing: ${body}`);
    if (code === 'C201') {
      assert.ok(body.includes('KES 200 is only the garbage component and must not be shown as balance'),
        'C201 garbage clarification missing');
    }
  }

  // ── read-only guarantee ────────────────────────────────────────────────
  eq(await count('payments'), paymentsBefore, 'payment rows changed during read-only test');
  eq(await count('message_logs'), messagesBefore, 'message logs changed during read-only test');
  console.log('final-outstanding corrections: all assertions passed');
}

main().catch((err) => {
  console.error(err.stack || err);
  process.exit(1);
});
