/**
 * Acceptance test — reconciliation enhancements (Dec 2026):
 *
 *  A. the RECONCILIATION INSTRUCTION SLOT (requirement 2): management's free-text
 *     instructions are interpreted against the real payment records and propose
 *     an allocation; anything unclear or unmatched is answered with a
 *     clarification question instead of being guessed. Nothing is ever written
 *     from an instruction.
 *  B. MONTH-LABELLED RENT (requirement 4): rent is allocated to a named month and
 *     the preview shows every category (even at zero), the per-receipt
 *     allocation with its reporting month, and the final tenant position.
 *     Earlier-month rent settles brought-forward arrears, which is exactly what
 *     the report's arrears bucket means — so the report maths is untouched.
 *  C. EDIT / REOPEN (requirement 6): a saved reconciliation is never permanently
 *     locked. Reopening is explicit and audited, voids the property closure, and
 *     once the month is finally approved it needs a separately-named override.
 *
 * Fixtures: house 999979, tenant ZZIN-01, two payments — all removed afterwards.
 * No genuine tenant data is touched, and no message is ever sent.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999979';
const CODE = 'ZZIN-01';
const MONTH = '2026-11';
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
    [`DELETE FROM audit_log WHERE entity_id = $1 OR entity_id = $2 OR details::text LIKE '%ZZIN%'`, [CODE, HOUSE]],
    [`DELETE FROM payments WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM water_invoices WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM tenants WHERE tenant_code = $1`, [CODE]],
    [`DELETE FROM houses WHERE paybill_number = $1`, [HOUSE]],
  ]) {
    try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

// The worked example from the requirement, verbatim.
const INSTRUCTION = 'The system has incorrectly recorded an overpayment of KES 16,000 for this tenant. '
  + 'This is not an overpayment. '
  + 'The KES 16,000 comprises KES 2,000 garbage fee, KES 7,000 security deposit and KES 7,000 October rent. '
  + 'The additional KES 7,000 payment is for November rent. '
  + 'Allocate each payment to its correct category and month using the original transaction references. '
  + 'Recalculate the November balance.';

(async () => {
  await cleanup();
  let srv;
  const ids = {};
  try {
    await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
      VALUES ($1, 'ZZIN House', 2, 'Occupied') ON CONFLICT (paybill_number) DO NOTHING`, [HOUSE]);
    await store.createTenant({
      tenant_code: CODE, name: 'ZZIN Instruction Tenant', phone_number: '+254700000987',
      property_name: 'ZZIN House', house_id: HOUSE, rent_amount: 7000,
      deposit_amount: 7000, deposit_paid: 7000, rent_due_date: '2026-12-05', status: 'Active',
      move_in_date: '2026-10-01',
    });
    // October's rent (7,000) is unpaid, so it is carried into November as
    // brought-forward arrears — which is exactly what "Rent – October" settles.
    await query(`UPDATE tenants SET
        garbage_fee_amount = 2000, garbage_fee_paid = 0,
        water_charge_amount = 0, water_charge_paid = 0,
        water_deposit_amount = 0, water_deposit_paid = 0,
        arrears = 7000, opening_advance_rent = 0, credit_balance = 0,
        advance_rent_balance = 0, advance_rent_until = NULL
      WHERE tenant_code = $1`, [CODE]);

    const pay = async (receipt, amount, date, bd, ref) => {
      const r = await query(
        `INSERT INTO payments (tenant_code, amount, overpayment_amount, payment_date, status, payment_type,
           receipt_number, mpesa_reference, billing_period, payment_mode, allocation_breakdown)
         VALUES ($1, $2, 0, $3, 'Approved', 'rent', $4, $5, $6, 'M-Pesa', $7) RETURNING id`,
        [CODE, amount, date, receipt, ref, MONTH, JSON.stringify(bd)]);
      return r.rows[0].id;
    };
    // Both receipts currently booked as one big overpayment — the defect the
    // written instruction describes.
    const MISRECORDED = {
      paymentType: 'rent', rentDue: 7000, rentAmount: 7000,
      rentSettled: 0, depositSettled: 0, waterDepositSettled: 0, garbageFeeSettled: 0,
      waterSettled: 0, penaltySettled: 0, arrearsSettled: 0, agreementSettled: 0, otherSettled: 0,
      overpayment: 0,
    };
    ids.p1 = await pay('ZZIN-RCT-1', 16000, '2026-11-04', { ...MISRECORDED, overpayment: 16000 }, 'ZZINREF1');
    ids.p2 = await pay('ZZIN-RCT-2', 7000, '2026-11-09', { ...MISRECORDED, overpayment: 7000 }, 'ZZINREF2');

    const app = express();
    app.use(express.json());
    app.use(BASE, require('../backend/routes/reconciliation'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = srv.address().port;
    const admin = (await query(`SELECT id, username FROM users WHERE role='admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
    check(!!admin, 'fixture: admin user exists');
    const token = jwt.sign({ sub: admin.id, username: admin.username, role: 'admin' },
      process.env.JWT_SECRET, { expiresIn: '20m' });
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
    const auditCount = async () => Number((await query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE entity_id = $1`, [CODE])).rows[0].n);

    // ═══ A. THE INSTRUCTION SLOT (requirement 2) ═════════════════════════════
    console.log('\n--- A. instruction interpretation ---');
    const beforeAudit = await auditCount();
    const beforeRows = (await query(`SELECT id, receipt_number, amount, payment_date::text AS d, mpesa_reference, allocation_breakdown
        FROM payments WHERE tenant_code = $1 ORDER BY id`, [CODE])).rows;

    const interp = await call('POST', `/units/${CODE}/interpret`, { month: MONTH, text: INSTRUCTION });
    check(interp.status === 200, 'A1. instructions are interpreted', interp.json);
    const it = interp.json;
    check(!!it.proposal && it.proposal.receipts.length === 2, 'A2. a proposal is produced from the written words', it.proposal);
    check((it.clarifications || []).length === 0, 'A3. no clarification needed for a clear instruction', it.clarifications);
    check(it.writes_nothing === true, 'A4. interpretation never writes');

    const byId = Object.fromEntries((it.proposal?.receipts || []).map((r) => [r.payment_id, r]));
    const r1 = byId[ids.p1] || {};
    const r2 = byId[ids.p2] || {};
    check(near(r1.security_deposit, 7000), 'A5. KES 7,000 read as security deposit', r1);
    check(near(r1.garbage, 2000), 'A6. KES 2,000 read as garbage fee', r1);
    check(near((r1.rentByMonth || {})['2026-10'], 7000), 'A7. KES 7,000 read as OCTOBER rent', r1.rentByMonth);
    check(near(r1.advance, 0), 'A8. "this is not an overpayment" cleared the overpayment', r1);
    check(near((r2.rentByMonth || {})['2026-11'], 7000), 'A9. the additional KES 7,000 read as NOVEMBER rent', r2.rentByMonth);
    check(it.coverage && it.coverage.receipts_covered === 2 && it.coverage.receipts_total === 2,
      'A10. both receipts are fully covered by the instructions', it.coverage);

    // Interpretation must not touch a single record.
    const afterRows = (await query(`SELECT id, receipt_number, amount, payment_date::text AS d, mpesa_reference, allocation_breakdown
        FROM payments WHERE tenant_code = $1 ORDER BY id`, [CODE])).rows;
    check(JSON.stringify(beforeRows) === JSON.stringify(afterRows), 'A11. no allocation was written by the interpretation');
    check(await auditCount() === beforeAudit, 'A12. no audit row was written by the interpretation');

    // Unclear instructions are answered with questions, never guessed.
    const vague = await call('POST', `/units/${CODE}/interpret`, {
      month: MONTH, text: 'The payment was wrong. Fix it please.',
    });
    check(vague.status === 200 && (vague.json.clarifications || []).length > 0,
      'A13. an unclear instruction asks for clarification instead of guessing', vague.json.clarifications);

    const bogus = await call('POST', `/units/${CODE}/interpret`, {
      month: MONTH, text: 'Allocate KES 5,000 to rent on receipt 999999.',
    });
    check((bogus.json.clarifications || []).some((c) => c.kind === 'receipt_not_found'),
      'A14. a receipt that does not exist is reported, never invented', bogus.json.clarifications);

    const short = await call('POST', `/units/${CODE}/interpret`, {
      month: MONTH, text: 'The KES 16,000 comprises KES 2,000 garbage fee.',
    });
    check((short.json.clarifications || []).some((c) => c.kind === 'decomposition_mismatch'),
      'A15. figures that do not add up are challenged', short.json.clarifications);

    // ═══ B. MONTH-LABELLED RENT + COMPLETE PREVIEW (requirement 4) ═══════════
    console.log('\n--- B. month-labelled rent and the preview ---');
    const proposal = {
      receipts: [
        { payment_id: ids.p1, security_deposit: 7000, garbage: 2000, rentByMonth: { '2026-10': 7000 }, rent: 7000 },
        { payment_id: ids.p2, rentByMonth: { '2026-11': 7000 }, rent: 7000 },
      ],
      charges: {
        monthly_rent: 7000, security_deposit_due: 7000, water_deposit_due: 0,
        garbage_fee_amount: 2000, water_consume_due: 0, agreement_fee: 0,
        water_charge_amount: 0, water_charge_paid: 0,
      },
      opening: { arrears: 7000, opening_advance_rent: 0, credit_balance: 0, advance_rent_balance: 0, advance_rent_until: null },
    };
    const CHECKLIST = {
      no_extra_payments: true, no_wrong_water_charge: true,
      preview_reviewed: true, explanation_recorded: true,
    };

    const pv = await call('POST', `/units/${CODE}/preview`, { month: MONTH, ...proposal, explanation: INSTRUCTION });
    check(pv.status === 200, 'B1. preview computes', pv.json);
    const table = pv.json.allocation_table || { rows: [] };
    const rowFor = (label) => (table.rows || []).find((r) => r.label === label) || {};
    check(near(rowFor('Security deposit').amount, 7000), 'B2. preview shows Security deposit 7,000', table.rows);
    check(near(rowFor('Water deposit').amount, 0), 'B3. Water deposit visible at zero');
    check(near(rowFor('Garbage fee').amount, 2000), 'B4. Garbage fee 2,000');
    check(near(rowFor('Water charges').amount, 0), 'B5. Water charges visible at zero');
    check(near(rowFor('Rent – October 2026').amount, 7000), 'B6. "Rent – October 2026" is its own row (7,000)', table.rows.map((r) => r.label));
    check(near(rowFor('Rent – November 2026').amount, 7000), 'B7. "Rent – November 2026" is its own row (7,000)');
    check(near(rowFor('Penalties').amount, 0), 'B8. Penalties visible at zero');
    check(near(rowFor('Other applicable charges').amount, 0), 'B9. Other charges visible at zero');
    check(near(table.total_allocated, 23000), 'B10. total allocated = 23,000', table.total_allocated);
    check(near(table.total_received, 23000) && near(table.unallocated, 0), 'B11. received 23,000 / unallocated 0', table);
    // Deposits, one-time and recurring charges stay distinguishable.
    const groups = Object.fromEntries((table.rows || []).map((r) => [r.label, r.group]));
    check(groups['Security deposit'] === 'deposit', 'B12. deposits are grouped as refundable deposits', groups['Security deposit']);
    check(groups['Garbage fee'] === 'monthly', 'B13. garbage is grouped as a recurring monthly charge', groups['Garbage fee']);
    check(groups['Rent – October 2026'] === 'carried', 'B14. October rent is marked as settling a previous month', groups['Rent – October 2026']);

    // Per-receipt view: receipt, ref, date, amount, allocation and its month.
    const perReceipt = pv.json.per_receipt || [];
    check(perReceipt.length === 2, 'B15. every receipt is listed separately', perReceipt.length);
    const pr1 = perReceipt.find((r) => r.receipt_number === 'ZZIN-RCT-1') || {};
    check(pr1.transaction_ref === 'ZZINREF1' && near(pr1.amount, 16000),
      'B16. transaction reference and original amount preserved', pr1);
    check(Object.keys(pr1.rent_by_month || {}).includes('2026-10'),
      'B17. the reporting month of each allocation is shown', pr1.rent_by_month);
    check(near(pr1.allocated, 16000) && near(pr1.unallocated, 0), 'B18. per-receipt allocation balances', pr1);

    // Final tenant position.
    const pos = pv.json.position || {};
    check(near(pos.total_received, 23000) && near(pos.total_allocated, 23000), 'B19. position: received / allocated', pos);
    check(typeof pos.remaining_rent_balance === 'number', 'B20. remaining rent balance is reported', pos.remaining_rent_balance);
    check(typeof pos.final_position === 'string' && pos.final_position.length > 0,
      'B21. final tenant position is stated', pos.final_position);

    // Rent-by-month must agree with the rent total (no double counting).
    const bad = await call('POST', `/units/${CODE}/preview`, {
      month: MONTH,
      ...proposal,
      receipts: [{ payment_id: ids.p1, security_deposit: 7000, garbage: 2000, rentByMonth: { '2026-10': 7000 }, rent: 9000 },
        { payment_id: ids.p2, rentByMonth: { '2026-11': 7000 }, rent: 7000 }],
    });
    check(bad.status === 400, 'B22. rent by month must equal the rent total', bad.json);

    // ═══ C. SAVE (requirement 7) ═════════════════════════════════════════════
    console.log('\n--- C. save and its effect on the report ---');
    const save = await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal,
      reason: 'receipt 16,000 settles garbage, deposit and October rent; the 7,000 settles November rent',
      verification_note: 'Checked against ZZINREF1 and ZZINREF2.',
      explanation: INSTRUCTION,
      checklist: CHECKLIST,
      confirmed: true,
    });
    check(save.status === 200 && save.json.ok === true, 'C1. Approve & Save succeeds', save.json);
    check(save.json.state === 'RECONCILED – SAVED', 'C2. unit marked RECONCILED – SAVED', save.json.state);

    const bd = async (id) => (await query(`SELECT allocation_breakdown FROM payments WHERE id = $1`, [id])).rows[0].allocation_breakdown;
    const b1 = await bd(ids.p1);
    const b2 = await bd(ids.p2);
    // Earlier-month rent settles brought-forward arrears — the report's own
    // meaning of that bucket. Current-month rent stays in the rent bucket.
    check(near(b1.rentSettled, 0) && near(b1.arrearsSettled, 7000),
      'C3. October rent lands in the arrears bucket (settles a previous month)', b1);
    check(near(b2.rentSettled, 7000) && near(b2.arrearsSettled, 0),
      'C4. November rent lands in the rent bucket', b2);
    check(near((b1.rentByMonth || {})['2026-10'], 7000) && near((b2.rentByMonth || {})['2026-11'], 7000),
      'C5. the month labels are persisted with the allocation', { b1: b1.rentByMonth, b2: b2.rentByMonth });
    check(near(b1.depositSettled, 7000) && near(b1.garbageFeeSettled, 2000),
      'C6. deposit and garbage allocated as approved', b1);

    // Receipt identity is immutable.
    const afterPayments = (await query(`SELECT id, receipt_number, amount, payment_date::text AS d, mpesa_reference FROM payments WHERE tenant_code = $1 ORDER BY id`, [CODE])).rows;
    check(afterPayments.length === 2, 'C7. no receipts created or duplicated', afterPayments.length);
    check(afterPayments.every((p, i) => p.id === beforeRows[i].id
      && p.receipt_number === beforeRows[i].receipt_number
      && near(p.amount, beforeRows[i].amount)
      && p.d === beforeRows[i].d
      && p.mpesa_reference === beforeRows[i].mpesa_reference),
    'C8. receipt numbers, amounts, dates and references unchanged', afterPayments);

    // Preview fidelity: the saved report row equals the previewed corrected row.
    const after = await call('GET', `/units/${CODE}/case?month=${MONTH}`);
    check(after.json.reconciliation.state === 'RECONCILED – SAVED', 'C9. case shows RECONCILED – SAVED', after.json.reconciliation.state);

    // ═══ D. EDIT / REOPEN (requirement 6) ════════════════════════════════════
    console.log('\n--- D. edit / reopen a saved reconciliation ---');
    const noSave = await call('POST', `/units/${CODE}/reopen`, {
      month: '2026-10', reason: 'should be refused, nothing saved for that month', confirmed: true,
    });
    check(noSave.status === 409, 'D1. a unit with nothing saved cannot be reopened', noSave.json);

    const reopen = await call('POST', `/units/${CODE}/reopen`, {
      month: MONTH, reason: 'management asked for the October rent split to be reviewed', confirmed: true,
    });
    check(reopen.status === 200 && reopen.json.ok === true, 'D2. a saved reconciliation can be reopened', reopen.json);
    check(reopen.json.state === 'REOPENED – CORRECTION REQUIRED', 'D3. state becomes REOPENED', reopen.json.state);
    check(reopen.json.previous_state === 'RECONCILED – SAVED', 'D4. the previous state is recorded', reopen.json.previous_state);
    check(reopen.json.property_closure_voided === false, 'D5. an open property is not flagged as voided', reopen.json);

    const again = await call('POST', `/units/${CODE}/reopen`, {
      month: MONTH, reason: 'trying to reopen twice in a row', confirmed: true,
    });
    check(again.status === 200 && again.json.already_reopened === true, 'D6. reopening twice is not duplicated', again.json);

    const unconfirmed = await call('POST', `/units/${CODE}/reopen`, {
      month: MONTH, reason: 'no confirmation given', confirmed: false,
    });
    check(unconfirmed.status === 400, 'D7. reopening requires explicit confirmation', unconfirmed.json);

    // The original saved version is preserved alongside the correction.
    const history = (await query(
      `SELECT action, details::text AS d FROM audit_log WHERE entity_id = $1 AND action LIKE 'reconciliation%' ORDER BY id`, [CODE])).rows;
    check(history.some((h) => h.action === 'reconciliation_allocation'),
      'D8. the original saved reconciliation is preserved', history.map((h) => h.action));
    check(history.some((h) => h.action === 'reconciliation_reopened'),
      'D9. the reopen is itself recorded in the audit trail', history.map((h) => h.action));

    // A reopened unit can be corrected and saved again — with a genuinely
    // revised allocation, which is the whole point of reopening.
    const resave = await call('POST', `/units/${CODE}/save`, {
      month: MONTH,
      receipts: [
        { payment_id: ids.p1, security_deposit: 7000, garbage: 2000, rentByMonth: { '2026-10': 3000, '2026-11': 4000 }, rent: 7000 },
        { payment_id: ids.p2, rentByMonth: { '2026-11': 7000 }, rent: 7000 },
      ],
      charges: proposal.charges,
      opening: proposal.opening,
      reason: 'reopened and re-approved after review of the month split',
      explanation: INSTRUCTION,
      checklist: CHECKLIST,
      confirmed: true,
    });
    check(resave.status === 200 && resave.json.already_saved !== true,
      'D10. a reopened unit can be corrected and saved again', resave.json);
    const history2 = (await query(
      `SELECT action FROM audit_log WHERE entity_id = $1 AND action = 'reconciliation_allocation'`, [CODE])).rows;
    check(history2.length === 2, 'D11. two saves, two audit rows — the first version is never overwritten', history2.length);
    const b1After = await bd(ids.p1);
    check(near(b1After.arrearsSettled, 3000) && near(b1After.rentSettled, 4000),
      'D12. the revised month split is the one now stored', b1After);

    // ═══ E. APPROVED MONTHS CANNOT DRIFT (requirement 6 boundary) ════════════
    console.log('\n--- E. an approved month cannot change silently ---');
    const close = await call('POST', `/properties/${HOUSE}/close`, { month: MONTH, mode: 'complete', note: 'all units processed' });
    check(close.status === 200, 'E1. property reconciliation closes', close.json);

    // The real production gate demands EVERY property of the month closed.
    const realGate = await call('POST', '/monthly/approve', {
      month: MONTH, note: 'attempting to approve while other properties are open', confirmed: true,
    });
    check(realGate.status === 422 && (realGate.json.open || []).length >= 1,
      'E2. monthly approval is refused while real properties are still open', realGate.json?.open);

    // The approved-month state is created SYNTHETICALLY rather than by really
    // approving November: /monthly/approve regenerates the persisted
    // MFR-2026-11 document, and a test must never overwrite a genuine
    // management report. Approval mechanics themselves are covered by
    // test_reconciliation_workflow.js step 7.
    const approvalRow = await query(
      `INSERT INTO audit_log (actor, action, entity_type, entity_id, details)
       VALUES ($1, 'reconciliation_month_approved', 'report_month', $2, $3) RETURNING id`,
      [admin.username, MONTH, JSON.stringify({
        month: MONTH,
        state: 'MONTH RECONCILED – APPROVED',
        note: 'fixture: simulated approval to exercise the approved-month guard',
        fixture: 'ZZIN-01',
        properties: [{ house_paybill: HOUSE, property_name: 'ZZIN House' }],
        approved_at: new Date().toISOString(),
      })]);
    const syntheticApprovalId = approvalRow.rows[0].id;

    const blocked = await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal,
      reason: 'attempting to change an approved month without reopening',
      explanation: INSTRUCTION, checklist: CHECKLIST, confirmed: true,
    });
    check(blocked.status === 409 && blocked.json.requires_reopen === true,
      'E3. saving an approved month is refused without an explicit reopen', blocked.json);

    const noOverride = await call('POST', `/units/${CODE}/reopen`, {
      month: MONTH, reason: 'want to change an approved month', confirmed: true,
    });
    check(noOverride.status === 409 && noOverride.json.requires_override === true,
      'E4. reopening an approved month demands a named override', noOverride.json);

    const shortOverride = await call('POST', `/units/${CODE}/reopen`, {
      month: MONTH, reason: 'want to change an approved month', confirmed: true,
      override_month: true, override_reason: 'too short',
    });
    check(shortOverride.status === 400, 'E5. the override needs a real reason', shortOverride.json);

    const override = await call('POST', `/units/${CODE}/reopen`, {
      month: MONTH, reason: 'want to change an approved month', confirmed: true,
      override_month: true,
      override_reason: 'Management directed a correction to an already approved month; recorded as an override.',
    });
    check(override.status === 200 && override.json.ok === true, 'E6. the audited override reopens the unit', override.json);
    const overrideRows = (await query(
      `SELECT details::text AS d FROM audit_log WHERE entity_id = $1 AND action = 'reconciliation_month_reopened'`, [MONTH])).rows;
    check(overrideRows.length === 1, 'E7. the month override is recorded separately and explicitly', overrideRows.length);
    check(overrideRows.length === 1 && JSON.parse(overrideRows[0].d).override === true,
      'E8. the override row is marked as an override', overrideRows[0]?.d);

    // The month is no longer approved once reopened.
    const monthly = await call('GET', `/monthly?month=${MONTH}`);
    check(!monthly.json.approved, 'E9. the month no longer counts as approved', monthly.json.approved);

    // A unit of the reopened month can be saved again.
    const afterReopen = await call('POST', `/units/${CODE}/save`, {
      month: MONTH, ...proposal,
      reason: 're-approved after the audited override of an approved month',
      explanation: INSTRUCTION, checklist: CHECKLIST, confirmed: true,
    });
    check(afterReopen.status === 200, 'E10. the reopened unit of an approved month can be saved again', afterReopen.json);

    await query(`DELETE FROM audit_log WHERE id = $1`, [syntheticApprovalId]);

    // ═══ G. MONTH-LABEL HYGIENE (pure — no writes) ══════════════════════════
    console.log('\n--- G. month label hygiene ---');
    const eng = require('../backend/services/reconciliationEngine');
    const stored = { rentSettled: 7000, arrearsSettled: 3000, rentByMonth: { '2026-10': 3000, '2026-11': 4000 } };
    const readBack = eng.categoriesOf(eng.parseBd(stored), 7000, 'rent', MONTH);
    check(near((readBack.rentByMonth || {})['2026-10'], 3000)
      && near((readBack.rentByMonth || {})['2026-11'], 4000),
    'G1. stored month labels are read back', readBack.rentByMonth);
    // The save MERGES the new breakdown over the stored one, so a cleared split
    // must be written explicitly — a merely absent key would leave stale labels.
    const cleared = eng.breakdownFor({ allocation_breakdown: stored }, { rent: 0, arrears: 0, rentByMonth: {} }, {});
    check(cleared.rentByMonth && Object.keys(cleared.rentByMonth).length === 0,
      'G2. clearing the rent split clears the old month labels (none left stale)', cleared.rentByMonth);
    const merged = { ...stored, ...cleared };
    check(Object.keys(merged.rentByMonth || {}).length === 0,
      'G3. after the save merge no stale month label survives', merged.rentByMonth);
    const legacy = eng.categoriesOf({ rentSettled: 5000 }, 5000, 'rent', MONTH);
    check(near((legacy.rentByMonth || {})[MONTH], 5000),
      'G4. an unlabelled row is attributed to the period being examined', legacy.rentByMonth);

    // ═══ F. SAFETY ══════════════════════════════════════════════════════════
    console.log('\n--- F. safety ---');
    check(await messageCount() === messagesBefore, 'F1. no message was sent during the whole workflow');

    await cleanup();
    const residue = Number((await query(`SELECT COUNT(*)::int AS n FROM payments WHERE tenant_code = $1`, [CODE])).rows[0].n);
    check(residue === 0, 'F2. fixtures fully removed', residue);
  } catch (err) {
    console.error('SUITE ERROR:', err);
    fail++;
    failures.push('suite error: ' + err.message);
  } finally {
    if (srv) await new Promise((r) => srv.close(r));
    await cleanup();
    console.log('\n===============================');
    console.log(`RESULT ${pass} passed / ${fail} failed`);
    if (failures.length) console.log('FAILURES: ' + failures.join(' | '));
    process.exit(fail ? 1 : 0);
  }
})();
