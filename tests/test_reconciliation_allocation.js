/**
 * Acceptance test — advanced reconciliation desk (per-receipt allocation).
 *
 * Reproduces the BH23 November 2026 case on a ZZ fixture:
 *   receipts 17,000 + 14,000 + 2,200 = 33,200, a mis-classified KES 3,000
 *   refundable water deposit sitting in the recurring water charge slot, and a
 *   live KES 800 water-only invoice.
 *
 * Asserts:
 *  1. the case file shows the ORIGINAL report figures labelled "NOT YET
 *     CORRECTED" with every receipt, reference and date intact;
 *  2. the preview is arithmetic only — nothing is written;
 *  3. the corrected figures come from the REAL report builder (fidelity: the
 *     previewed row equals the row the report shows after saving);
 *  4. Final Approval & Save needs confirmation, an explanation, a ticked
 *     checklist and a non-reserved reason;
 *  5. saving preserves receipt identity, rewrites allocations, records the
 *     audited before/after, and is idempotent (never applied twice);
 *  6. the Enhanced Monthly Report keeps showing the saved figures whenever it
 *     is reopened, and no message is ever sent.
 *
 * Fixtures: house 999978, tenant ZZRD-01, one water invoice, 3 payments — all
 * removed afterwards. No genuine tenant data is touched.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999978';
const CODE = 'ZZRD-01';
const MONTH = '2026-11';
const WTR = 'ZZRD-WTR-1';
const BASE = '/api/reconciliation';

let pass = 0, fail = 0;
const failures = [];
const check = (ok, label, extra) => {
  if (ok) { pass++; console.log('PASS ' + label); }
  else { fail++; failures.push(label); console.log('FAIL ' + label + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
};
const near = (a, b) => Math.abs(Number(a || 0) - Number(b || 0)) < 0.01;

async function cleanup() {
  for (const [sql, params] of [
    [`DELETE FROM invoice_payment_links WHERE payment_id IN (SELECT id FROM payments WHERE tenant_code = $1)`, [CODE]],
    [`DELETE FROM audit_log WHERE entity_id = $1 OR details::text LIKE '%ZZRD%'`, [CODE]],
    [`DELETE FROM payments WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM water_invoices WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenants WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM houses WHERE paybill_number = $1`, [HOUSE]],
  ]) {
    try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

// The BH23-shaped allocation snapshots (as the approval allocator wrote them).
const P1_BD = {
  paymentType: 'rent', firstPayment: true, onboarding: true, onboardingTotal: 33200,
  rentDue: 15000, rentAmount: 15000, rentPaidBefore: 0, arrearsBefore: 0,
  rentSettled: 13800, waterSettled: 3000, garbageFeeSettled: 200, depositSettled: 0,
  arrearsSettled: 0, penaltySettled: 0, agreementSettled: 0, overpayment: 0,
  remainingRent: 1200, remainingDeposit: 15000, remainingGarbage: 0, remainingWater: 0,
  remainingArrears: 0, remainingBalance: 16200,
};
const P2_BD = {
  paymentType: 'rent', firstPayment: false,
  rentDue: 1200, rentAmount: 15000, rentPaidBefore: 13800, arrearsBefore: 0,
  rentSettled: 1200, waterSettled: 0, garbageFeeSettled: 0, depositSettled: 12800,
  arrearsSettled: 0, penaltySettled: 0, agreementSettled: 0, overpayment: 0,
  remainingRent: 0, remainingDeposit: 2200, remainingGarbage: 0, remainingWater: 0,
  remainingArrears: 0, remainingBalance: 2200,
};
const P3_BD = {
  paymentType: 'rent', firstPayment: false,
  rentDue: 0, rentAmount: 15000, rentPaidBefore: 15000, arrearsBefore: 0,
  rentSettled: 0, waterSettled: 0, garbageFeeSettled: 0, depositSettled: 2200,
  arrearsSettled: 0, penaltySettled: 0, agreementSettled: 0, overpayment: 0,
  remainingRent: 0, remainingDeposit: 0, remainingGarbage: 0, remainingWater: 0,
  remainingArrears: 0, remainingBalance: 0,
};

// The approved BH23 allocation (management's correction).
const PROPOSAL = {
  receipts: [
    { payment_id: 'P1', security_deposit: 15000, water_deposit: 2000 },
    { payment_id: 'P2', water_deposit: 1000, rent: 13000 },
    { payment_id: 'P3', rent: 2000, garbage: 200 },
  ],
  charges: {
    monthly_rent: 15000, security_deposit_due: 15000, water_deposit_due: 3000,
    garbage_fee_amount: 200, water_consume_due: 800, agreement_fee: 0,
    water_charge_amount: 0, water_charge_paid: 0,
  },
  opening: { arrears: 0, opening_advance_rent: 0, credit_balance: 0, advance_rent_balance: 0, advance_rent_until: null },
};
const CHECKLIST = {
  no_extra_payments: true, no_wrong_water_charge: true,
  preview_reviewed: true,
};
const EXPLANATION = 'BH23 November 2026 reconciled against the three original payment receipts totalling KES 33,200.';

(async () => {
  await cleanup();
  let srv;
  const ids = {};
  try {
    await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
      VALUES ($1, 'ZZRD House', 3, 'Occupied') ON CONFLICT (paybill_number) DO NOTHING`, [HOUSE]);
    await store.createTenant({
      tenant_code: CODE, name: 'ZZRD Reconcile Tenant', phone_number: '+254700000986',
      property_name: 'ZZRD House', house_id: HOUSE, rent_amount: 15000,
      deposit_amount: 15000, deposit_paid: 15000, rent_due_date: '2026-12-05', status: 'Active',
      move_in_date: '2026-10-01',
    });
    // The mis-classified refundable water deposit sitting in the recurring
    // water charge slot (exactly the BH23 defect), and unpaid garbage.
    await query(`UPDATE tenants SET
        deposit_amount = 15000, deposit_paid = 15000,
        garbage_fee_amount = 200, garbage_fee_paid = 0,
        water_charge_amount = 3000, water_charge_paid = 3000,
        water_deposit_amount = 0, water_deposit_paid = 0,
        arrears = 0, opening_advance_rent = 0, credit_balance = 0,
        advance_rent_balance = 0, advance_rent_until = NULL
      WHERE tenant_code = $1`, [CODE]);

    await query(
      `INSERT INTO water_invoices (wtr_number, tenant_code, tenant_name, property_name, house_paybill_number,
         unit_label, billing_month, payment_month, previous_reading, current_reading, units_used, rate_per_unit,
         total_amount, total_amount_payable, status, rent_amount, garbage_fee, rent_arrears, garbage_arrears, other_arrears)
       VALUES ($1, $2, 'ZZRD Reconcile Tenant', 'ZZRD House', $3, $4, $5, $5, 0, 4, 4, 200, 800, 800, 'Finalized', 0, 0, 0, 0, 0)`,
      [WTR, CODE, HOUSE, CODE, MONTH]);

    const pay = async (receipt, amount, date, bd, ref) => {
      const r = await query(
        `INSERT INTO payments (tenant_code, amount, overpayment_amount, payment_date, status, payment_type,
           receipt_number, mpesa_reference, billing_period, payment_mode, allocation_breakdown)
         VALUES ($1, $2, 0, $3, 'Approved', 'rent', $4, $5, $6, 'M-Pesa', $7) RETURNING id`,
        [CODE, amount, date, receipt, ref, MONTH, JSON.stringify(bd)]);
      return r.rows[0].id;
    };
    // Same amounts, dates and mis-allocations as the live BH23 case.
    ids.p1 = await pay('ZZRD-RCT-1', 17000, '2026-11-29', P1_BD, 'ZZREF1');
    ids.p2 = await pay('ZZRD-RCT-2', 14000, '2026-10-28', P2_BD, 'ZZREF2');
    ids.p3 = await pay('ZZRD-RCT-3', 2200, '2026-10-29', P3_BD, 'ZZREF3');
    const prop = (id) => ({ P1: ids.p1, P2: ids.p2, P3: ids.p3 }[id]);
    const proposal = {
      ...PROPOSAL,
      receipts: PROPOSAL.receipts.map((r) => ({ ...r, payment_id: prop(r.payment_id) })),
    };

    // ── HTTP harness ───────────────────────────────────────────────────────
    const app = express();
    app.use(express.json());
    app.use(BASE, require('../backend/routes/reconciliation'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = srv.address().port;
    const admin = (await query(`SELECT id, username FROM users WHERE role='admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
    check(!!admin, 'fixture: admin user exists');
    const token = jwt.sign({ sub: admin.id, username: admin.username, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '20m' });
    const call = async (method, p, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${BASE}${p}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null; try { json = await res.json(); } catch (_) {}
      return { status: res.status, json };
    };
    const messageCount = async () => Number((await query(`SELECT COUNT(*)::int AS n FROM message_logs`)).rows[0].n);
    const messagesBefore = await messageCount();

    // ── 1. dashboard + case file ───────────────────────────────────────────
    const dash = await call('GET', `/units?month=${MONTH}&house_paybill=${HOUSE}`);
    check(dash.status === 200 && dash.json.units.length === 1, '1. property dashboard lists the unit', dash.json);
    const dashRow = dash.json?.units?.[0] || {};
    check(['PENDING', 'FLAGGED – NEEDS VERIFICATION'].includes(dashRow.reconciliation?.state),
      '1b. unit starts unprocessed (PENDING)', dashRow.reconciliation);
    check((dashRow.flags || []).some((f) => f.code === 'unresolved_overpayment'),
      '1b2. the unexplained KES 2,200 overpayment is flagged before correction', dashRow.flags);
    check(near(dashRow.total_received, 33200), '1c. dashboard total received = 33,200', dashRow.total_received);
    check(near(dashRow.overpayment, 2200) && near(dashRow.outstanding, 0), '1d. original position: overpayment 2,200 / outstanding 0', dashRow);

    const caseRes = await call('GET', `/units/${CODE}/case?month=${MONTH}`);
    check(caseRes.status === 200, '2. case file loads', caseRes.status);
    const c = caseRes.json;
    check(/NOT YET CORRECTED/.test(c.original.label), '2b. original figures labelled NOT YET CORRECTED', c.original.label);
    check(near(c.original.balance, -2200) && c.original.status === 'OVERPAYMENT',
      '2c. original report row = BH23 shape (balance -2,200 OVERPAYMENT)', { balance: c.original.balance, status: c.original.status });
    check(near(c.original.deposit, 15000) && near(c.original.deposit_security, 15000) && near(c.original.deposit_water, 0),
      '2d. original refundable deposits: 15,000 security / 0 water', { d: c.original.deposit, s: c.original.deposit_security, w: c.original.deposit_water });
    check(c.receipts.length === 3 && near(c.consolidated.total_received, 33200),
      '2e. all three receipts retrieved (total 33,200)', c.consolidated.total_received);
    const refs = c.receipts.map((r) => r.transaction_ref).sort().join(',');
    check(refs === 'ZZREF1,ZZREF2,ZZREF3', '2f. M-Pesa references preserved', refs);
    check(c.charges.water_from_invoice === true && near(c.charges.water_consume_due, 800),
      '2g. KES 800 water invoice is the water charge source', c.charges);
    check(c.reconciliation.state === 'PENDING', '2h. case starts PENDING', c.reconciliation.state);

    // ── 3. preview is arithmetic only ──────────────────────────────────────
    const beforePayments = (await query(`SELECT id, receipt_number, amount, payment_date::text AS d, mpesa_reference, allocation_breakdown FROM payments WHERE tenant_code = $1 ORDER BY id`, [CODE])).rows;
    const beforeAudit = Number((await query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE entity_id = $1`, [CODE])).rows[0].n);

    const previewRes = await call('POST', `/units/${CODE}/preview`, {
      month: MONTH, ...proposal, explanation: EXPLANATION,
    });
    check(previewRes.status === 200, '3. preview computes', previewRes.json);
    const pv = previewRes.json;
    const cmp = Object.fromEntries((pv.comparison || []).map((r) => [r.field, r]));
    check(near(cmp.overpayment.corrected, 0) && near(cmp.overpayment.original, 2200),
      '3b. overpayment 2,200 -> 0', cmp.overpayment);
    check(near(cmp.security_deposit.corrected, 15000) && near(cmp.water_deposit.corrected, 3000)
      && near(cmp.deposits_total.corrected, 18000),
      '3c. deposits split 15,000 security + 3,000 water = 18,000', {
        s: cmp.security_deposit.corrected, w: cmp.water_deposit.corrected, t: cmp.deposits_total.corrected });
    check(near(cmp.rent_allocated.corrected, 15000) && near(cmp.garbage_paid.corrected, 200),
      '3d. rent 15,000 + garbage 200 allocated', {
        r: cmp.rent_allocated.corrected, g: cmp.garbage_paid.corrected });
    check(near(pv.consolidated.total_allocated, 33200) && near(pv.consolidated.unallocated, 0),
      '3e. total allocated 33,200 / unallocated 0', pv.consolidated);
    check(near(pv.corrected.balance, 0) && pv.corrected.status === 'CLEARED',
      '3f. corrected report row: outstanding 0 / status CLEARED (PAID)', {
        balance: pv.corrected.balance, status: pv.corrected.status });
    const flagCodes = (pv.flags || []).map((f) => f.code);
    check(flagCodes.includes('water_invoice_unsettled'),
      '3g. the KES 800 water invoice is flagged as a separate unsettled invoice', flagCodes);
    check(flagCodes.includes('deposit_satisfied_rule'),
      '3h. the evidence rule that clears the balance is disclosed', flagCodes);
    const manualIds = (pv.checklist || []).filter((i) => !i.auto).map((i) => i.id);
    check(manualIds.includes('no_extra_payments') && manualIds.includes('no_wrong_water_charge')
      && manualIds.includes('preview_reviewed') && !manualIds.includes('explanation_recorded'),
      '3i. essential management verification checkboxes present, no redundant explanation box', manualIds);

    const afterPreviewPayments = (await query(`SELECT id, receipt_number, amount, payment_date::text AS d, mpesa_reference, allocation_breakdown FROM payments WHERE tenant_code = $1 ORDER BY id`, [CODE])).rows;
    const afterPreviewAudit = Number((await query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE entity_id = $1`, [CODE])).rows[0].n);
    check(JSON.stringify(beforePayments) === JSON.stringify(afterPreviewPayments),
      '3j. preview wrote nothing (payments byte-identical)');
    check(beforeAudit === afterPreviewAudit, '3k. preview wrote no audit rows');

    // ── 4. save guards ─────────────────────────────────────────────────────
    const badAlloc = JSON.parse(JSON.stringify(proposal));
    badAlloc.receipts[0].security_deposit = 999;
    check((await call('POST', `/units/${CODE}/preview`, { month: MONTH, ...badAlloc })).status === 400,
      '4. unbalanced receipt allocation is rejected');
    check((await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal, reason: 'reconcile BH23 november receipts', explanation: EXPLANATION,
      checklist: CHECKLIST,
    })).status === 400, '4b. save without confirmed:true is rejected');
    check((await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal, reason: 'correct water charge to signed invoice 9', explanation: EXPLANATION,
      checklist: CHECKLIST, confirmed: true,
    })).status === 400, '4c. reserved system reason text is rejected');
    const noExpl = await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal, reason: 'reconcile BH23 november receipts', explanation: 'too short',
      checklist: CHECKLIST, confirmed: false,
    });
    check(noExpl.status === 400 && /confirmed/i.test(noExpl.json.error || '')
      && !/explanation/i.test(noExpl.json.error || ''),
      '4d. no separate management explanation required (validation passes the explanation stage)', noExpl.json);
    const noTick = await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal, reason: 'reconcile BH23 november receipts', explanation: EXPLANATION,
      checklist: { preview_reviewed: true }, confirmed: true,
    });
    check(noTick.status === 422, '4e. unticked verification checklist blocks the save', noTick);

    // ── 5. Final Approval & Save ───────────────────────────────────────────
    const saveRes = await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal,
      reason: 'reconcile BH23 november receipts to the three original payments',
      verification_note: 'Checked against M-Pesa references ZZREF1/ZZREF2/ZZREF3.',
      explanation: EXPLANATION,
      checklist: CHECKLIST,
      confirmed: true,
    });
    check(saveRes.status === 200 && saveRes.json.ok === true, '5. Final Approval & Save succeeds', saveRes.json);
    const sv = saveRes.json;
    check(sv.state === 'RECONCILED – SAVED', '5b. unit marked RECONCILED – SAVED', sv.state);
    check(near(sv.counters_changed.water_deposit_paid, 3000) && near(sv.counters_changed.water_deposit_amount, 3000),
      '5c. refundable water deposit recorded (3,000)', sv.counters_changed);
    check(near(sv.counters_changed.water_charge_amount, 0) && near(sv.counters_changed.water_charge_paid, 0),
      '5d. mis-classified recurring water charge removed', sv.counters_changed);

    // Receipt identity is immutable.
    const afterPayments = (await query(`SELECT id, receipt_number, amount, payment_date::text AS d, mpesa_reference FROM payments WHERE tenant_code = $1 ORDER BY id`, [CODE])).rows;
    const identity = beforePayments.every((b, i) => {
      const a = afterPayments[i];
      return a && a.id === b.id && a.receipt_number === b.receipt_number
        && near(a.amount, b.amount) && a.d === b.d && a.mpesa_reference === b.mpesa_reference;
    });
    check(identity, '5e. receipt numbers, amounts, dates and references unchanged', afterPayments);
    check(afterPayments.length === 3, '5f. no receipts created or duplicated', afterPayments.length);

    // Allocations persisted as approved.
    const bd = async (id) => (await query(`SELECT allocation_breakdown FROM payments WHERE id = $1`, [id])).rows[0].allocation_breakdown;
    const b1 = await bd(ids.p1), b2 = await bd(ids.p2), b3 = await bd(ids.p3);
    check(near(b1.depositSettled, 15000) && near(b1.waterDepositSettled, 2000),
      '5g. receipt 1 allocated: 15,000 security + 2,000 water deposit', b1);
    check(near(b2.waterDepositSettled, 1000) && near(b2.rentSettled, 13000),
      '5h. receipt 2 allocated: 1,000 water deposit + 13,000 rent', b2);
    check(near(b3.rentSettled, 2000) && near(b3.garbageFeeSettled, 200),
      '5i. receipt 3 allocated: 2,000 rent + 200 garbage', b3);
    const totals = [b1, b2, b3].reduce((acc, x) => ({
      rent: acc.rent + Number(x.rentSettled || 0),
      sec: acc.sec + Number(x.depositSettled || 0),
      wat: acc.wat + Number(x.waterDepositSettled || 0),
      gar: acc.gar + Number(x.garbageFeeSettled || 0),
    }), { rent: 0, sec: 0, wat: 0, gar: 0 });
    check(near(totals.rent, 15000) && near(totals.sec, 15000) && near(totals.wat, 3000) && near(totals.gar, 200),
      '5j. consolidated allocation = 15,000/15,000/3,000/200', totals);

    // Tenant ledger.
    const t = (await query(`SELECT * FROM tenants WHERE tenant_code = $1`, [CODE])).rows[0];
    check(near(t.water_deposit_amount, 3000) && near(t.water_deposit_paid, 3000),
      '5k. tenant water deposit ledger 3,000 / 3,000', { a: t.water_deposit_amount, p: t.water_deposit_paid });
    check(near(t.deposit_amount, 15000) && near(t.deposit_paid, 15000),
      '5l. security deposit ledger untouched at 15,000', { a: t.deposit_amount, p: t.deposit_paid });
    check(near(t.water_charge_amount, 0) && near(t.water_charge_paid, 0),
      '5m. recurring water charge slot cleared', { a: t.water_charge_amount, p: t.water_charge_paid });

    // Audit trail.
    const audits = (await query(
      `SELECT id, actor, action, details::text AS details FROM audit_log
        WHERE action = 'reconciliation_allocation' AND entity_id = $1 ORDER BY id`, [CODE])).rows;
    check(audits.length === 1, '5n. exactly one audited reconciliation_allocation row', audits.length);
    const details = JSON.parse(audits[0].details);
    check(details.month === MONTH && details.fingerprint && details.explanation === EXPLANATION,
      '5o. audit row carries month, fingerprint and management explanation', {
        month: details.month, fp: !!details.fingerprint });
    check(details.allocations.length === 3 && details.allocations[0].before && details.allocations[0].after,
      '5p. audit row keeps full before/after of every receipt', details.allocations.length);
    check(!!details.counter_before && near(details.counter_before.water_charge_amount, 3000),
      '5q. audit row keeps the previous counter values', details.counter_before);

    // ── 6. fidelity: the live report shows exactly what was previewed ──────
    const report = await store.buildEnhancedMonthlyReport(MONTH, HOUSE);
    const row = (report.units || []).find((u) => u.tenant_code === CODE);
    check(!!row, '6. report row exists after save', !!row);
    const fields = ['balance', 'rent_due', 'rent_paid', 'rent_paid_cash', 'deposit', 'deposit_security',
      'deposit_water', 'water', 'garbage', 'monthly_rent', 'total_received'];
    const drift = fields.filter((f) => !near(row[f], pv.corrected[f]))
      .map((f) => `${f}: preview ${pv.corrected[f]} vs report ${row[f]}`);
    check(drift.length === 0, '6b. saved report row === previewed corrected row (no drift)', drift);
    check(row.status === pv.corrected.status, '6c. saved status matches the preview', {
      preview: pv.corrected.status, report: row.status });
    check(near(row.deposit, 18000) && near(row.deposit_security, 15000) && near(row.deposit_water, 3000),
      '6d. report shows combined 18,000 refundable deposits, split preserved', {
        d: row.deposit, s: row.deposit_security, w: row.deposit_water });
    check(near(row.balance, 0) && row.status === 'CLEARED',
      '6e. report: outstanding 0 / overpayment 0 / status PAID(CLEARED)', { b: row.balance, s: row.status });

    // Reopening the case shows the saved figures as the report's own.
    const reopened = await call('GET', `/units/${CODE}/case?month=${MONTH}`);
    check(near(reopened.json.original.balance, 0) && reopened.json.original.status === 'CLEARED',
      '6f. reopening the report shows the saved corrected figures', {
        b: reopened.json.original.balance, s: reopened.json.original.status });
    check(reopened.json.reconciliation.state === 'RECONCILED – SAVED',
      '6g. case shows RECONCILED – SAVED', reopened.json.reconciliation.state);
    const dash2 = await call('GET', `/units?month=${MONTH}&house_paybill=${HOUSE}`);
    check(dash2.json.units[0].reconciliation.state === 'RECONCILED – SAVED'
      && dash2.json.progress.reconciled === 1,
      '6h. property dashboard shows the unit reconciled', dash2.json.progress);

    // ── 7. idempotency ─────────────────────────────────────────────────────
    const save2 = await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal,
      reason: 'reconcile BH23 november receipts to the three original payments',
      verification_note: 'Checked against M-Pesa references ZZREF1/ZZREF2/ZZREF3.',
      explanation: EXPLANATION,
      checklist: CHECKLIST,
      confirmed: true,
    });
    check(save2.status === 200 && save2.json.already_saved === true,
      '7. the identical reconciliation is never applied twice', save2.json);
    const audits2 = (await query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'reconciliation_allocation' AND entity_id = $1`, [CODE])).rows[0].n;
    check(audits2 === 1, '7b. no duplicate audit rows after re-save', audits2);
    const paymentsAfter2 = (await query(`SELECT COUNT(*)::int AS n FROM payments WHERE tenant_code = $1`, [CODE])).rows[0].n;
    check(paymentsAfter2 === 3, '7c. still exactly 3 receipts (no duplicates)', paymentsAfter2);

    // ── 8. no messages, ever ───────────────────────────────────────────────
    check((await messageCount()) === messagesBefore, '8. no message was sent during the whole workflow');
  } catch (err) {
    fail++;
    failures.push('unexpected error: ' + err.message);
    console.error('ERROR', err);
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    await cleanup();
    console.log('');
    console.log(`RESULT ${pass} passed / ${fail} failed`);
    if (failures.length) console.log('FAILURES: ' + failures.join(' | '));
    process.exit(fail ? 1 : 0);
  }
})();
