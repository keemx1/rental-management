/**
 * Acceptance test — v110 dedicated OVERPAYMENT RECEIPT + Rent Paid Up To.
 *
 *  1. A genuine full overpayment uses a dedicated template with the approved
 *     letterhead, title and all required fields (normal receipts untouched).
 *  2. Rent Paid Up To is the last FULLY settled month using the actual monthly
 *     obligation (rent + configured recurring charges), never rent alone.
 *  3. A day >01 advance marker credits the month BEFORE the marker; next rent
 *     due comes from the billing schedule, never from +30 days.
 *  4. Partial markers and arrears never promote a partial period.
 *  5. Statements, invoices, the tenant profile, consolidation and WhatsApp
 *     credit summaries all expose the same authoritative paid-up-to value.
 *  6. Regenerating an overpayment receipt updates the document in place — one
 *     row per payment, same receipt number, filename and payment link.
 *  7. EX604 live reconciliation remains 31 December 2026 / 5 January 2027.
 *
 * Fixtures: house 999984, tenant ZZOPV-* (removed afterwards). No messages
 * are sent and no live tenant/payment rows are modified.
 */
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const jwt = require('jsonwebtoken');
const express = require('express');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');
const {
  buildReceiptHtml,
  buildOverpaymentReceiptHtml,
  isOverpaymentReceipt,
  generateAndStoreReceipt,
  buildTenantStatementHtml,
  buildRentInvoiceHtml,
} = require('../backend/services/documentStore');
const { appendCreditConsolidation } = require('../backend/services/messages');

const CODE = 'ZZOPV-01';
let pass = 0;
let fail = 0;
const failures = [];
function check(ok, label, extra) {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ` -> ${JSON.stringify(extra)}` : '')); }
}

async function cleanup() {
  let filePaths = [];
  try {
    const docs = await query(`SELECT file_path FROM documents WHERE tenant_code LIKE 'ZZOPV-%' AND file_path IS NOT NULL`);
    filePaths = docs.rows.map((r) => r.file_path).filter(Boolean);
  } catch (_) {}
  for (const sql of [
    `DELETE FROM documents WHERE tenant_code LIKE 'ZZOPV-%'`,
    `DELETE FROM credit_allocations WHERE tenant_code LIKE 'ZZOPV-%'`,
    `DELETE FROM payments WHERE tenant_code LIKE 'ZZOPV-%'`,
    `DELETE FROM message_logs WHERE tenant_code LIKE 'ZZOPV-%'`,
    `DELETE FROM audit_log WHERE entity_id LIKE 'ZZOPV-%' OR details::text LIKE '%ZZOPV%'`,
    `DELETE FROM tenants WHERE tenant_code LIKE 'ZZOPV-%'`,
    `DELETE FROM houses WHERE paybill_number = '999984'`,
  ]) {
    try { await query(sql, []); } catch (e) { console.error('[cleanup]', e.message); }
  }
  for (const p of filePaths) { try { fs.unlinkSync(p); } catch (_) {} }
}

async function main() {
  await cleanup();
  await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
    VALUES ('999984', 'ZZOPV Apartments', 4, 'unknown')`);
  await store.createTenant({
    tenant_code: CODE, name: 'ZZOPV Tenant', phone_number: '+254700001701',
    property_name: 'ZZOPV Apartments', house_id: '999984', rent_amount: 39000,
    deposit_amount: 39000, move_in_date: '2026-09-01', rent_due_date: '2026-11-05',
    status: 'Active',
  });
  await query(
    `UPDATE tenants SET garbage_fee_amount = 200, garbage_fee_frequency = 'monthly',
       garbage_fee_paid = 200, water_charge_amount = 0, water_charge_paid = 0,
       rent_paid_this_month = 39000, credit_balance = 0, arrears = 0,
       advance_rent_balance = 0, advance_rent_until = '2027-01-02', status = 'Paid'
     WHERE tenant_code = $1`, [CODE]
  );

  const allocation = {
    paymentType: 'rent', rentAmount: 39000, rentPaidBefore: 39000,
    rentSettled: 0, overpayment: 39200, remainingBalance: 0,
  };
  const earlierAllocation = {
    paymentType: 'rent', rentAmount: 39000, rentPaidBefore: 0,
    rentSettled: 39000, overpayment: 39200, remainingBalance: 0,
  };
  const mkPay = (receipt, date, amount, op, period, bd) => query(
    `INSERT INTO payments
       (tenant_code, amount, overpayment_amount, payment_date, status, payment_type,
        receipt_number, mpesa_reference, billing_period, payment_mode, allocation_breakdown, tenancy_id)
     VALUES ($1,$2,$3,$4,'Approved','rent',$5,$6,$7,'M-Pesa',$8,NULL) RETURNING *`,
    [CODE, amount, op, date, receipt, `${receipt}-REF`, period, JSON.stringify(bd)]
  ).then((r) => r.rows[0]);
  const earlier = await mkPay('R-V110-1', '2026-10-26', 39200, 39200, '2026-11', earlierAllocation);
  const current = await mkPay('R-V110-2', '2026-11-28', 39200, 39200, '2026-11', allocation);

  try {
    const tenant = await store.getTenant(CODE);
    const cons = await store.getOverpaymentConsolidation(CODE);
    const paidUp = await store.getRentPaidUpTo(CODE);

    // ── 1. Dedicated template / exact required fields ──────────────────────
    check(isOverpaymentReceipt(current, allocation),
      '1. genuine full overpayment is recognised for the dedicated receipt');
    const html = await buildOverpaymentReceiptHtml(tenant, current, allocation, cons);
    const required = [
      'GUTENBERG ELITE HOME &amp; PROPERTY MANAGEMENTS', 'OVERPAYMENT RECEIPT',
      'R-V110-2', 'ZZOPV Tenant', '39,200', 'November 2026', 'R-V110-2-REF',
      '31 December 2026', '5 January 2027', '28 November 2026', 'ZZOPV Apartments',
      'Previous Overpayment Brought Forward', 'Current Payment Received',
      'Amount Allocated to Advance Rent', 'Remaining Overpayment Available',
      'Credit Balance', '{{GEHM_STAMP_LINE}}',
    ];
    for (const needle of required) {
      check(html.includes(needle), `1. template renders: ${needle}`);
    }
    const normal = buildReceiptHtml(tenant, current,
      { paymentType: 'rent', overpayment: 0, remainingBalance: 0 }, cons);
    check(normal.includes('PAYMENT RECEIPT') && !normal.includes('OVERPAYMENT RECEIPT'),
      '1b. normal receipt wording/template unchanged');
    check(!isOverpaymentReceipt({ payment_type: 'rent', overpayment_amount: 0 }, { overpayment: 0 }),
      '1c. ordinary rent payment never selects the overpayment template');
    check(!isOverpaymentReceipt(
      { payment_type: 'rent', overpayment_amount: 4700 },
      { rentAmount: 37000, rentPaidBefore: 4900, rentSettled: 32100, overpayment: 4700 }
    ), '1d. mixed rent + overpayment receipt keeps the NORMAL template');
    check(!isOverpaymentReceipt(
      { payment_type: 'rent', overpayment_amount: 180 },
      { rentAmount: 8000, rentPaidBefore: 8000, rentSettled: 0, waterSettled: 180, overpayment: 0 }
    ), '1e. a receipt that settled a charge keeps the NORMAL template');

    // ── 2/3. Authoritative paid-up-to ─────────────────────────────────────
    check(!!paidUp && paidUp.paid_up_to === '2026-12-31'
      && paidUp.next_rent_due === '2027-01-05',
      '2. EX604-class paid-up-to is 31 Dec 2026 / next due 5 Jan 2027', paidUp && {
        p: paidUp.paid_up_to, n: paidUp.next_rent_due, o: paidUp.monthly_obligation,
      });
    check(paidUp.monthly_obligation === 39200
      && paidUp.obligation_breakdown.rent === 39000
      && paidUp.obligation_breakdown.garbage === 200,
      '2b. full obligation is rent + configured monthly garbage (no universal fee)');

    const withCharges = store.computeRentPaidUpTo({
      tenant_code: 'ZZUNIT', rent_amount: 10000, rent_due_date: '2026-11-07',
      rent_paid_this_month: 10000, garbage_fee_amount: 200,
      garbage_fee_frequency: 'monthly', garbage_fee_paid: 200,
      water_charge_amount: 300, water_charge_paid: 300, arrears: 0,
      credit_balance: 0, advance_rent_balance: 0, advance_rent_until: null,
    }, []);
    check(withCharges.current_cycle_fully_settled && withCharges.monthly_obligation === 10500
      && withCharges.paid_up_to === '2026-11-30',
      '2c. water + garbage count toward full settlement', withCharges);
    const rentOnly = store.computeRentPaidUpTo({
      tenant_code: 'ZZUNIT', rent_amount: 10000, rent_due_date: '2026-11-05',
      rent_paid_this_month: 10000, garbage_fee_amount: 200,
      garbage_fee_frequency: 'monthly', garbage_fee_paid: 0,
      water_charge_amount: 0, water_charge_paid: 0, arrears: 0,
      credit_balance: 0, advance_rent_balance: 0, advance_rent_until: null,
    }, []);
    check(!rentOnly.current_cycle_fully_settled && rentOnly.paid_up_to === null,
      '2d. rent alone never closes a month when recurring charges are unpaid');

    const partialMarker = store.computeRentPaidUpTo({
      tenant_code: 'ZZUNIT', rent_amount: 10000, rent_due_date: '2026-11-05',
      rent_paid_this_month: 10000, arrears: 0, credit_balance: 0,
      garbage_fee_amount: 0, water_charge_amount: 0,
      advance_rent_balance: 0, advance_rent_until: '2027-01-02',
    }, []);
    check(partialMarker.paid_up_to === '2026-12-31'
      && partialMarker.next_rent_due === '2027-01-05',
      '3. day >01 marker closes the prior full month; next due from schedule', partialMarker);
    const advanceBlocked = store.computeRentPaidUpTo({
      tenant_code: 'ZZUNIT', rent_amount: 10000, rent_due_date: '2026-11-05',
      rent_paid_this_month: 5000, arrears: 5000, credit_balance: 0,
      garbage_fee_amount: 0, water_charge_amount: 0,
      advance_rent_balance: 40000, advance_rent_until: '2027-03-01',
    }, []);
    check(advanceBlocked.paid_up_to === null,
      '4. future advance never jumps over an unpaid current cycle', advanceBlocked);
    const previousSettled = store.computeRentPaidUpTo({
      tenant_code: 'ZZUNIT', rent_amount: 10000, rent_due_date: '2026-11-05',
      rent_paid_this_month: 0, arrears: 5000, credit_balance: 0,
      garbage_fee_amount: 0, water_charge_amount: 0,
      advance_rent_balance: 0, advance_rent_until: null,
    }, [{
      status: 'Approved', payment_type: 'rent', amount: 10000,
      billing_period: '2026-10', payment_date: '2026-10-05',
      allocation_breakdown: { rentSettled: 10000, overpayment: 0 },
    }]);
    check(previousSettled.paid_up_to === '2026-10-31'
      && previousSettled.next_rent_due === '2026-11-05',
    '4b. an unpaid current month keeps the last settled period end', previousSettled);
    const pendingIgnored = store.computeRentPaidUpTo({
      tenant_code: 'ZZUNIT', rent_amount: 10000, rent_due_date: '2026-11-05',
      rent_paid_this_month: 0, arrears: 10000, credit_balance: 0,
      garbage_fee_amount: 0, water_charge_amount: 0,
      advance_rent_balance: 0, advance_rent_until: null,
    }, [{
      status: 'Pending', payment_type: 'rent', amount: 10000,
      billing_period: '2026-10', payment_date: '2026-10-05',
      allocation_breakdown: { rentSettled: 10000, overpayment: 0 },
    }]);
    check(pendingIgnored.paid_up_to === null,
      '4c. pending/reversed rows never settle a period', pendingIgnored);
    const oneTimeGarbage = store.computeRentPaidUpTo({
      tenant_code: 'ZZUNIT', rent_amount: 10000, rent_due_date: '2026-11-05',
      rent_paid_this_month: 10000, arrears: 0, credit_balance: 0,
      garbage_fee_amount: 200, garbage_fee_frequency: 'one_time', garbage_fee_paid: 0,
      water_charge_amount: 0, water_charge_paid: 0,
      advance_rent_balance: 0, advance_rent_until: null,
    }, []);
    check(oneTimeGarbage.monthly_obligation === 10000
      && oneTimeGarbage.paid_up_to === '2026-11-30',
    '4d. one-time garbage is not rebilled as a monthly obligation', oneTimeGarbage);

    // ── 5. Statement / invoice / summary surfaces ─────────────────────────
    const stmt = await store.getTenantStatement(CODE, '2026-12');
    check(stmt && stmt.summary.advance_applied === 39200
      && stmt.summary.paid_up_to === '2026-12-31',
      '5. December statement credits the covered month exactly once', stmt && {
        a: stmt.summary.advance_applied, p: stmt.summary.paid_up_to,
      });
    const stmtHtml = buildTenantStatementHtml(stmt, 'ZZOPV-ST-1', '2026-11-28');
    check(stmtHtml.includes('Rent Paid Up To: 31 December 2026'),
      '5b. tenant statement PDF shows Rent Paid Up To');
    const invoice = await store.getRentInvoiceData(CODE, '2026-12');
    check(invoice && invoice.closing_balance === 0 && invoice.paid_up_to === '2026-12-31',
      '5c. December invoice settles at zero with the same paid-up-to', invoice && {
        b: invoice.closing_balance, p: invoice.paid_up_to,
      });
    const invHtml = buildRentInvoiceHtml(invoice, 'ZZOPV-INV-1', '2026-11-28');
    check(invHtml.includes('Rent Paid Up To') && invHtml.includes('31 December 2026')
      && invHtml.includes('Next rent due') && invHtml.includes('5 January 2027'),
      '5d. invoice PDF shows paid-up-to and next due');
    check(cons.rent_paid_up_to === '2026-12-31'
      && cons.next_rent_due_from_paid_up_to === '2027-01-05',
      '5e. overpayment consolidation/advance summary carries paid-up-to');
    const summary = appendCreditConsolidation('BASE', cons, current, allocation, paidUp);
    check(summary.includes('Rent Paid Up To: 31 December 2026'),
      '5f. payment/credit summary carries the same authoritative date');
    check(!appendCreditConsolidation('BASE', { has_activity: false, receipts: [] }).includes('Rent Paid Up To'),
      '5g. normal confirmation wording is not changed when there is no credit activity');

    const app = express();
    app.use(express.json());
    app.use('/api/tenants', require('../backend/routes/tenants'));
    const srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    try {
      const PORT = srv.address().port;
      const u = (await query(
        `SELECT id, username, role FROM users WHERE role = 'admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`
      )).rows[0];
      const token = jwt.sign({ sub: u.id, username: u.username, role: u.role }, process.env.JWT_SECRET, { expiresIn: '10m' });
      const res = await fetch(`http://127.0.0.1:${PORT}/api/tenants/${encodeURIComponent(CODE)}/profile`,
        { headers: { Authorization: `Bearer ${token}` } });
      const profile = await res.json();
      check(res.status === 200 && profile.summary?.rent_paid_up_to === '2026-12-31'
        && profile.summary?.next_rent_due_from_paid_up_to === '2027-01-05',
      '5h. tenant dashboard API exposes Rent Paid Up To', profile.summary && {
        p: profile.summary.rent_paid_up_to, n: profile.summary.next_rent_due_from_paid_up_to,
      });
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }

    // ── 6. In-place PDF regeneration, no duplicate document ───────────────
    const firstDoc = await generateAndStoreReceipt(tenant, current, allocation, cons);
    const secondDoc = await generateAndStoreReceipt(tenant, current, allocation, cons);
    const docs = (await query(
      `SELECT id, doc_number, title, filename, payment_id, file_path
         FROM documents WHERE tenant_code = $1 AND doc_type = 'receipt' ORDER BY id`, [CODE]
    )).rows;
    check(!!firstDoc && !!secondDoc && Number(firstDoc.id) === Number(secondDoc.id),
      '6. regeneration updates the SAME document row');
    check(docs.length === 1 && docs[0].doc_number === 'R-V110-2'
      && Number(docs[0].payment_id) === Number(current.id)
      && docs[0].title === 'Overpayment Receipt R-V110-2',
      '6b. exactly one overpayment receipt row per payment', docs);
    check(fs.existsSync(docs[0].file_path)
      && fs.readFileSync(docs[0].file_path).slice(0, 5).toString() === '%PDF-',
      '6c. regenerated PDF is valid and downloadable');
    const paymentsAfter = (await query(
      `SELECT id, receipt_number, amount, overpayment_amount FROM payments
        WHERE tenant_code = $1 ORDER BY id`, [CODE]
    )).rows;
    check(paymentsAfter.length === 2
      && paymentsAfter.every((p) => p.receipt_number && Number(p.amount) === 39200),
      '6d. no duplicate payments or altered receipt numbers', paymentsAfter);

    // ── 7. Live EX604 read-only reconciliation ────────────────────────────
    const ex604 = await store.getRentPaidUpTo('EX604');
    check(ex604 && ex604.paid_up_to === '2026-12-31'
      && ex604.next_rent_due === '2027-01-05',
      '7. live EX604 remains 31 December 2026 / 5 January 2027', ex604 && {
        p: ex604.paid_up_to, n: ex604.next_rent_due,
      });
  } finally {
    await cleanup();
  }

  console.log('\n===============================');
  console.log(`RESULT: ${pass} passed, ${fail} failed`);
  if (fail) { console.log('FAILURES:\n - ' + failures.join('\n - ')); process.exitCode = 1; }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
