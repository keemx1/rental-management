/**
 * Acceptance test — property-based, sequential finalized-month reconciliation
 * workflow (SYSTEM ENHANCEMENT step 2).
 *
 * Covers, on ZZ fixtures for the finalized month 2026-11:
 *   1. only finalized months are offered (never the live month);
 *   2. the property dashboard shows all five progress counters;
 *   3. unit lookup stays inside the selected property and month;
 *   4. a unit can be corrected & saved independently (audited), and the
 *      property dashboard updates automatically;
 *   5. CONFIRM RECORDS CORRECT – NO CHANGES records an attestation without
 *      touching any financial record, and is distinguished from corrections;
 *   6. property closure: complete mode is refused while units are outstanding,
 *      exceptional mode needs acknowledged units + a reason and is never
 *      represented as full completion;
 *   7. final monthly review + approval regenerates the monthly report document
 *      and is idempotent;
 *   8. another property's records are unaffected and other months unchanged.
 *
 * Fixtures: houses 999979/999980, tenants ZZRW-01/02/03 and ZZRW-X1 — all
 * removed afterwards.
 */
require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../backend/config/database');
const store = require('../backend/storage/store');

const HOUSE = '999979';
const HOUSE2 = '999980';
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
    [`DELETE FROM invoice_payment_links WHERE payment_id IN (SELECT id FROM payments WHERE tenant_code LIKE 'ZZRW%')`, []],
    [`DELETE FROM audit_log WHERE entity_id LIKE 'ZZRW%' OR details::text LIKE '%ZZRW%'`, []],
    [`DELETE FROM payments WHERE tenant_code LIKE 'ZZRW%'`, []],
    [`DELETE FROM water_invoices WHERE tenant_code LIKE 'ZZRW%'`, []],
    [`DELETE FROM tenants WHERE tenant_code LIKE 'ZZRW%'`, []],
    [`DELETE FROM houses WHERE paybill_number IN ($1, $2)`, [HOUSE, HOUSE2]],
  ]) {
    try { await query(sql, params); } catch (e) { console.error('[cleanup]', e.message); }
  }
}

(async () => {
  await cleanup();
  let srv;
  try {
    await query(`INSERT INTO houses (paybill_number, house_name, total_units, occupancy_status)
      VALUES ($1, 'ZZRW House', 3, 'Occupied'), ($2, 'ZZRW Other House', 1, 'Occupied')
      ON CONFLICT (paybill_number) DO NOTHING`, [HOUSE, HOUSE2]);

    for (const [code, name, house, paybill] of [
      ['ZZRW-01', 'ZZRW Correctable', HOUSE, HOUSE],
      ['ZZRW-02', 'ZZRW Already Correct', HOUSE, HOUSE],
      ['ZZRW-03', 'ZZRW Unallocated', HOUSE, HOUSE],
      ['ZZRW-X1', 'ZZRW Other Property', HOUSE2, HOUSE2],
    ]) {
      await store.createTenant({
        tenant_code: code, name, phone_number: '+254700000985',
        property_name: 'ZZRW House', house_id: paybill, rent_amount: 10000,
        deposit_amount: 10000, deposit_paid: 10000, rent_due_date: '2026-12-05', status: 'Active',
        move_in_date: '2026-10-01',
      });
      await query(`UPDATE tenants SET garbage_fee_amount = 200, garbage_fee_paid = 0,
        water_charge_amount = 0, water_charge_paid = 0, arrears = 0, opening_advance_rent = 0,
        credit_balance = 0, advance_rent_balance = 0, advance_rent_until = NULL
        WHERE tenant_code = $1`, [code]);
    }

    const pay = async (code, receipt, amount, date, bd) => {
      const r = await query(
        `INSERT INTO payments (tenant_code, amount, overpayment_amount, payment_date, status, payment_type,
           receipt_number, mpesa_reference, billing_period, payment_mode, allocation_breakdown)
         VALUES ($1, $2, 0, $3, 'Approved', 'rent', $4, $5, $6, 'M-Pesa', $7) RETURNING id`,
        [code, amount, date, receipt, `ZZREF-${receipt}`, MONTH, JSON.stringify(bd)]);
      return r.rows[0].id;
    };
    // ZZRW-01: rent 10,000 + garbage 200 fully paid, deposit money mis-bucketed.
    const p1 = await pay('ZZRW-01', 'ZZRW-RCT-1', 10200, '2026-11-05', {
      paymentType: 'rent', rentDue: 10000, rentAmount: 10000, arrearsBefore: 0,
      rentSettled: 10000, garbageFeeSettled: 200, depositSettled: 0, waterSettled: 0,
      arrearsSettled: 0, penaltySettled: 0, overpayment: 0,
      remainingRent: 0, remainingGarbage: 0, remainingDeposit: 10000, remainingBalance: 10000,
    });
    const p2 = await pay('ZZRW-01', 'ZZRW-RCT-2', 10000, '2026-11-06', {
      paymentType: 'rent', rentDue: 0, rentAmount: 10000, arrearsBefore: 0,
      rentSettled: 0, garbageFeeSettled: 0, depositSettled: 10000, waterSettled: 0,
      arrearsSettled: 0, penaltySettled: 0, overpayment: 0,
      remainingRent: 0, remainingGarbage: 0, remainingDeposit: 0, remainingBalance: 0,
    });
    // ZZRW-02: already correct (rent + garbage settled, deposit recorded).
    await pay('ZZRW-02', 'ZZRW-RCT-3', 10200, '2026-11-05', {
      paymentType: 'rent', rentDue: 10000, rentAmount: 10000, arrearsBefore: 0,
      rentSettled: 10000, garbageFeeSettled: 200, depositSettled: 0, waterSettled: 0,
      arrearsSettled: 0, penaltySettled: 0, overpayment: 0,
      remainingRent: 0, remainingGarbage: 0, remainingDeposit: 0, remainingBalance: 0,
    });
    // ZZRW-03: 2,000 of the receipt is unallocated on purpose (needs verification).
    await pay('ZZRW-03', 'ZZRW-RCT-4', 7000, '2026-11-05', {
      paymentType: 'rent', rentDue: 10000, rentAmount: 10000, arrearsBefore: 0,
      rentSettled: 5000, garbageFeeSettled: 0, depositSettled: 0, waterSettled: 0,
      arrearsSettled: 0, penaltySettled: 0, overpayment: 0,
      remainingRent: 5000, remainingGarbage: 200, remainingDeposit: 0, remainingBalance: 5200,
    });
    await pay('ZZRW-X1', 'ZZRW-RCT-5', 10200, '2026-11-05', {
      paymentType: 'rent', rentDue: 10000, rentAmount: 10000, arrearsBefore: 0,
      rentSettled: 10000, garbageFeeSettled: 200, depositSettled: 0, waterSettled: 0,
      arrearsSettled: 0, penaltySettled: 0, overpayment: 0,
      remainingRent: 0, remainingGarbage: 0, remainingDeposit: 0, remainingBalance: 0,
    });

    // ── HTTP harness ───────────────────────────────────────────────────────
    const app = express();
    app.use(express.json());
    app.use(BASE, require('../backend/routes/reconciliation'));
    srv = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const port = srv.address().port;
    const admin = (await query(`SELECT id, username FROM users WHERE role='admin' AND is_active IS DISTINCT FROM false ORDER BY id LIMIT 1`)).rows[0];
    const token = jwt.sign({ sub: admin.id, username: admin.username, role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '30m' });
    const call = async (method, p, body) => {
      const res = await fetch(`http://127.0.0.1:${port}${BASE}${p}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      let json = null; try { json = await res.json(); } catch (_) {}
      return { status: res.status, json };
    };

    // ── 1. finalized months only ───────────────────────────────────────────
    const months = await call('GET', '/months');
    const current = new Date().toISOString().slice(0, 7);
    check(months.status === 200 && Array.isArray(months.json.months), '1. finalized month list loads', months.json);
    check(months.json.months.includes(MONTH), '1b. November 2026 is available (finalized)', months.json.months.slice(0, 3));
    check(!months.json.months.includes(current), '1c. the live month is never offered', { current, months: months.json.months.slice(0, 3) });

    // ── 2. property dashboard + counters ───────────────────────────────────
    let dash = await call('GET', `/units?month=${MONTH}&house_paybill=${HOUSE}`);
    check(dash.status === 200 && dash.json.units.length === 3, '2. dashboard lists exactly this property\'s 3 units', dash.json.units?.length);
    check(dash.json.units.every((u) => u.tenant_code.startsWith('ZZRW-') && !u.tenant_code.includes('X1')),
      '2b. no unit of another property appears', dash.json.units.map((u) => u.tenant_code));
    let p = dash.json.progress;
    check(p.total === 3 && p.pending === 3 && p.corrected_saved === 0, '2c. progress starts 3 registered / 3 pending', p);
    check(p.needs_verification === 1, '2d. the unallocated unit is flagged for verification', p);
    const flagged = dash.json.units.find((u) => u.tenant_code === 'ZZRW-03');
    check(flagged.state === 'FLAGGED – NEEDS VERIFICATION' && flagged.flags.some((f) => f.code === 'unallocated_money'),
      '2e. unallocated money is reported as a data flag', flagged.state);

    // ── 3. unit lookup stays inside the property/month ─────────────────────
    const wrongScope = await call('GET', `/units/${'ZZRW-X1'}/case?month=${MONTH}`);
    check(wrongScope.status === 200 && wrongScope.json.tenant.house_paybill_number === HOUSE2,
      '3. a case can be read, but it carries its own property identity', wrongScope.json?.tenant?.house_paybill_number);
    const dashOther = await call('GET', `/units?month=${MONTH}&house_paybill=${HOUSE2}`);
    check(dashOther.json.units.length === 1 && dashOther.json.units[0].tenant_code === 'ZZRW-X1',
      '3b. the other property keeps its own separate dashboard', dashOther.json.units.map((u) => u.tenant_code));

    // ── 4. correct & save ZZRW-01 independently ────────────────────────────
    const proposal = {
      month: MONTH,
      receipts: [
        { payment_id: p1, rent: 10000, garbage: 200 },
        { payment_id: p2, security_deposit: 10000 },
      ],
      charges: {
        monthly_rent: 10000, security_deposit_due: 10000, water_deposit_due: 0,
        garbage_fee_amount: 200, water_consume_due: 0, agreement_fee: 0,
        water_charge_amount: 0, water_charge_paid: 0,
      },
      opening: { arrears: 0, opening_advance_rent: 0, credit_balance: 0, advance_rent_balance: 0, advance_rent_until: null },
    };
    const save = await call('POST', '/units/ZZRW-01/save', {
      ...proposal,
      reason: 'ZZRW-01 November reconciliation against the original receipts',
      verification_note: 'Checked the two receipts and their M-Pesa references.',
      explanation: 'ZZRW-01 November 2026 reconciled against two original receipts totalling KES 20,200.',
      checklist: { no_extra_payments: true, no_wrong_water_charge: true, preview_reviewed: true, explanation_recorded: true },
      confirmed: true,
    });
    check(save.status === 200 && save.json.ok, '4. one unit is corrected & saved on its own', save.json);
    dash = await call('GET', `/units?month=${MONTH}&house_paybill=${HOUSE}`);
    p = dash.json.progress;
    check(p.corrected_saved === 1 && p.pending === 2, '4b. the dashboard updates automatically after the save', p);
    check(dash.json.units.find((u) => u.tenant_code === 'ZZRW-01').state === 'RECONCILED – SAVED',
      '4c. the saved unit is marked RECONCILED – SAVED');

    // ── 5. CONFIRM RECORDS CORRECT ─────────────────────────────────────────
    const payCountBefore = Number((await query(`SELECT COUNT(*)::int AS n FROM payments WHERE tenant_code = 'ZZRW-02'`)).rows[0].n);
    const confirm = await call('POST', '/units/ZZRW-02/confirm', {
      month: MONTH, note: 'Receipts, allocations and report figures all agree.', confirmed: true,
    });
    check(confirm.status === 200 && confirm.json.state === 'CONFIRMED – NO CHANGES',
      '5. a correct unit can be confirmed without changes', confirm.json);
    const confirmAudit = (await query(
      `SELECT details::text AS details FROM audit_log WHERE action = 'reconciliation_confirmed' AND entity_id = 'ZZRW-02'`)).rows;
    check(confirmAudit.length === 1 && JSON.parse(confirmAudit[0].details).records_changed === false,
      '5b. the confirmation is traceable and records no financial change', confirmAudit.length);
    const payCountAfter = Number((await query(`SELECT COUNT(*)::int AS n FROM payments WHERE tenant_code = 'ZZRW-02'`)).rows[0].n);
    check(payCountBefore === payCountAfter, '5c. no payment or receipt was created by the confirmation');
    dash = await call('GET', `/units?month=${MONTH}&house_paybill=${HOUSE}`);
    p = dash.json.progress;
    check(p.confirmed_no_changes === 1 && p.corrected_saved === 1 && p.pending === 1,
      '5d. confirmed units are counted separately from corrected units', p);
    const again = await call('POST', '/units/ZZRW-02/confirm', {
      month: MONTH, note: 'Checked again.', confirmed: true,
    });
    check(again.status === 200 && again.json.already_confirmed === true,
      '5e. a second confirmation is not duplicated', again.json);
    const savedConfirm = await call('POST', '/units/ZZRW-01/confirm', {
      month: MONTH, note: 'no changes', confirmed: true,
    });
    check(savedConfirm.status === 409, '5f. a corrected unit cannot also be "confirmed without changes"', savedConfirm.status);

    // ── 6. CLOSE PROPERTY RECONCILIATION ───────────────────────────────────
    const closeBlocked = await call('POST', `/properties/${HOUSE}/close`, { month: MONTH, mode: 'complete' });
    check(closeBlocked.status === 422 && (closeBlocked.json.unresolved || []).some((u) => u.unit === 'ZZRW-03'),
      '6. complete closure is refused while a unit is outstanding, and names it', closeBlocked.json);
    const exceptionalNoAck = await call('POST', `/properties/${HOUSE}/close`, {
      month: MONTH, mode: 'exceptional', reason: 'The outstanding unit needs landlord confirmation of its receipts.',
    });
    check(exceptionalNoAck.status === 422, '6b. exceptional closure needs every outstanding unit acknowledged', exceptionalNoAck.status);
    const exceptional = await call('POST', `/properties/${HOUSE}/close`, {
      month: MONTH, mode: 'exceptional',
      reason: 'The outstanding unit needs landlord confirmation of its receipts.',
      acknowledged_units: ['ZZRW-03'],
    });
    check(exceptional.status === 200 && exceptional.json.mode === 'exceptional'
      && exceptional.json.full_completion === false
      && exceptional.json.state === 'CLOSED WITH EXCEPTIONS',
      '6c. exceptional closure records acknowledged units and is not full completion', exceptional.json);
    const closedAgain = await call('POST', `/properties/${HOUSE}/close`, { month: MONTH, mode: 'complete' });
    check(closedAgain.status === 422, '6d. an exceptional closure does not hide the outstanding unit', closedAgain.status);

    // ── 7. final monthly review + approval ─────────────────────────────────
    // The approval regenerates the month's report document in place. Record
    // whether the document row pre-existed so cleanup only removes a row this
    // test itself created (never a genuine management document).
    const mfrBefore = Number((await query(
      `SELECT COUNT(*)::int AS n FROM documents WHERE doc_type = 'monthly_financial_report' AND doc_number = $1`,
      [`MFR-${MONTH}`])).rows[0].n);
    let monthly = await call('GET', `/monthly?month=${MONTH}`);
    check(monthly.status === 200 && monthly.json.properties.length >= 2, '7. monthly dashboard lists the properties', monthly.json.totals);
    check(monthly.json.totals.corrected_saved >= 1 && monthly.json.totals.confirmed_no_changes >= 1,
      '7b. monthly totals separate corrected and confirmed units', monthly.json.totals);
    const approveBlocked = await call('POST', '/monthly/approve', {
      month: MONTH, note: 'Final review of the month.', confirmed: true,
    });
    check(approveBlocked.status === 422 && (approveBlocked.json.open || []).length > 1,
      '7c. monthly approval is refused while properties are open, and names them', approveBlocked.json?.open);

    // Finish the fixture property so it closes as complete.
    await call('POST', '/units/ZZRW-X1/confirm', {
      month: MONTH, note: 'Receipts and report figures agree.', confirmed: true,
    });
    const closeOther = await call('POST', `/properties/${HOUSE2}/close`, { month: MONTH, mode: 'complete' });
    check(closeOther.status === 200 && closeOther.json.full_completion === true,
      '7d. the second property closes as complete once its units are processed', closeOther.json);

    // Approval mechanics (audit + report regeneration + idempotency) run
    // against a fixture-scoped overview: in production the gate above demands
    // EVERY property of the month closed (asserted in 7c against the real 12).
    const engine = require('../backend/services/reconciliationEngine');
    const realOverview = engine.monthlyOverview;
    engine.monthlyOverview = async (m) => {
      const real = await realOverview(m);
      const mine = real.properties.filter((p) => [HOUSE, HOUSE2].includes(String(p.house_paybill)));
      return {
        ...real,
        properties: mine,
        totals: { ...real.totals, properties: mine.length, properties_open: mine.filter((x) => !x.closed).length },
        ready_to_approve: mine.length > 0 && mine.every((x) => x.closed),
      };
    };
    const approve = await call('POST', '/monthly/approve', {
      month: MONTH,
      note: 'November 2026 reconciliation reviewed property by property and approved.',
      confirmed: true,
    });
    engine.monthlyOverview = realOverview;
    check(approve.status === 200 && approve.json.state === 'MONTH RECONCILED – APPROVED',
      '7e. final monthly approval records management approval', approve.json);
    check(approve.json.reports && approve.json.reports.monthly_financial_report,
      '7f. the monthly report document is regenerated from the approved records', approve.json.reports);
    const approveAgain = await call('POST', '/monthly/approve', {
      month: MONTH, note: 'November 2026 approved again.', confirmed: true,
    });
    check(approveAgain.status === 200 && approveAgain.json.already_approved === true,
      '7g. monthly approval is idempotent', approveAgain.json);
    monthly = await call('GET', `/monthly?month=${MONTH}`);
    check(!!monthly.json.approved, '7h. the monthly dashboard shows the approval', monthly.json.approved?.actor);
    const approveAudit = (await query(
      `SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'reconciliation_month_approved' AND entity_id = $1`, [MONTH])).rows[0].n;
    check(approveAudit === 1, '7i. exactly one monthly approval record', approveAudit);

    // ── 8. other months and other properties unchanged ─────────────────────
    const dec = await store.buildEnhancedMonthlyReport('2026-12', HOUSE);
    const decRow = (dec.units || []).find((u) => u.tenant_code === 'ZZRW-01');
    check(decRow && Number(decRow.rent_paid_cash || 0) === 0,
      '8. the live month (December) is untouched by November corrections', decRow && decRow.rent_paid_cash);
    const oct = await store.buildEnhancedMonthlyReport('2026-10', HOUSE2);
    check((oct.units || []).some((u) => u.tenant_code === 'ZZRW-X1'),
      '8b. the other property\'s records still resolve for their own month');
    const x1Payments = (await query(`SELECT COUNT(*)::int AS n FROM payments WHERE tenant_code = 'ZZRW-X1'`)).rows[0].n;
    const x1Audits = (await query(
      `SELECT action FROM audit_log WHERE entity_id = 'ZZRW-X1' AND action LIKE 'reconciliation_%'`)).rows;
    check(x1Payments === 1
      && x1Audits.length === 1 && x1Audits[0].action === 'reconciliation_confirmed',
      '8c. the other property got only its own explicit confirmation — no financial correction',
      { x1Payments, actions: x1Audits.map((a) => a.action) });
    const x1Bd = (await query(`SELECT allocation_breakdown FROM payments WHERE tenant_code = 'ZZRW-X1'`)).rows[0].allocation_breakdown;
    check(Number(x1Bd.rentSettled) === 10000 && Number(x1Bd.depositSettled || 0) === 0,
      '8d. its receipt allocation is untouched', x1Bd);

    // ── 9. saved work survives (state is server-side) ──────────────────────
    const resumed = await call('GET', `/units?month=${MONTH}&house_paybill=${HOUSE}`);
    check(resumed.json.units.find((u) => u.tenant_code === 'ZZRW-01').state === 'RECONCILED – SAVED'
      && resumed.json.units.find((u) => u.tenant_code === 'ZZRW-02').state === 'CONFIRMED – NO CHANGES',
      '9. completed work survives re-opening the module (server-side state)', resumed.json.units.map((u) => u.state));

    // Remove the regenerated report document row only if this test created it.
    if (mfrBefore === 0) {
      await query(`DELETE FROM documents WHERE doc_type = 'monthly_financial_report' AND doc_number = $1`, [`MFR-${MONTH}`]);
    }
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
